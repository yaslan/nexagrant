import type { Prisma } from '@prisma/client';
import type { TenantTx } from '@/lib/db';
import type { NoteEntry, OpportunityItem } from '@/lib/k5-pipeline/pipelineStore';
import { BOARD_NOTES_PER_OPPORTUNITY } from '@/lib/k5-pipeline/board-notes';

/**
 * NG-455 — pipeline notes live in `OpportunityNote`, and this file is their one reader and
 * writer.
 *
 * Before this table a note posted on a card went to the process-local buffer of
 * `pipelineStore.ts`, which never holds a database-loaded card; the action ignored the `false` it
 * got back and answered `success: true`, and the board page did not load notes at all. Every note
 * was gone on the next page load (docs/agent-results/NG-452-be-gnd.md, finding #2).
 *
 * Both functions take the caller's tenant transaction (`withTenant`), so RLS applies to the read
 * and the write, and `tenantId` is in every `where` as well (CLAUDE.md rule 1).
 */

/** The note columns the board draws, with the author's display name. */
const NOTE_SELECT = {
  id: true,
  text: true,
  authorUserId: true,
  createdAt: true,
  author: { select: { name: true, email: true } },
} satisfies Prisma.OpportunityNoteSelect;

type NoteRow = Prisma.OpportunityNoteGetPayload<{ select: typeof NOTE_SELECT }>;

/**
 * NG-467 (NG-455 O-3): the board loads only the newest N notes of each card
 * (`BOARD_NOTES_PER_OPPORTUNITY`), so a card with a long history does not inflate every board load.
 * The query takes the newest N (descending) and the result is reversed back to oldest-first.
 * Older notes stay in the table and in the GDPR export.
 */
const NOTE_ORDER_NEWEST_FIRST = [{ createdAt: 'desc' }, { id: 'desc' }] satisfies Prisma.OpportunityNoteOrderByWithRelationInput[];

/**
 * A stored note as the board draws it.
 *
 * `authorName` is empty when the note has no author on file — a note backfilled from
 * `Opportunity.notes`, whose writer was never recorded, or one whose author account was erased
 * (SET NULL). The board renders its own translated "unknown author" for that; no name is invented
 * here. `createdAt` is an ISO instant: the board formats it in the viewer's time zone
 * (CLAUDE.md rule 10), which the server does not know.
 */
export function toNoteEntry(row: NoteRow): NoteEntry {
  const name = row.author?.name || row.author?.email || '';
  return {
    id: row.id,
    text: row.text,
    authorId: row.authorUserId ?? undefined,
    authorName: name,
    authorAvatar: name ? name.charAt(0).toUpperCase() : '',
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * The tenant's live opportunities with their notes, newest-updated first — what the board page
 * renders. A soft-deleted (KVKK/GDPR erasure) opportunity is left out.
 */
export async function findBoardOpportunities(tx: TenantTx, tenantId: string): Promise<OpportunityItem[]> {
  const rows = await tx.opportunity.findMany({
    where: { tenantId, deletedAt: null },
    orderBy: { updatedAt: 'desc' },
    include: {
      noteEntries: {
        where: { tenantId },
        orderBy: NOTE_ORDER_NEWEST_FIRST,
        take: BOARD_NOTES_PER_OPPORTUNITY,
        select: NOTE_SELECT,
      },
      // NG-467 B-1: the real total, so the board's count and its search hint do not depend on the
      // newest-N slice above.
      _count: { select: { noteEntries: { where: { tenantId } } } },
    },
  });
  return rows.map(({ noteEntries, _count, ...opp }) => ({
    ...opp,
    // Newest-first from the query; the board draws oldest-first.
    notesList: [...noteEntries].reverse().map(toNoteEntry),
    noteCount: _count.noteEntries,
  }));
}

/**
 * The first note of a new opportunity — the "first note / strategy" field of the create form —
 * written in the caller's transaction, right after the opportunity row. Blank text writes nothing
 * and returns `null`.
 */
export async function createFirstOpportunityNote(
  tx: TenantTx,
  input: { tenantId: string; opportunityId: string; authorUserId: string; text: string | undefined },
): Promise<NoteEntry | null> {
  const text = input.text?.trim();
  if (!text) return null;
  const row = await tx.opportunityNote.create({
    data: { tenantId: input.tenantId, opportunityId: input.opportunityId, authorUserId: input.authorUserId, text },
    select: NOTE_SELECT,
  });
  return toNoteEntry(row);
}

/**
 * Writes one note under `authorUserId` — the session user, never a value from the browser
 * (NG-450). Returns `null` when the opportunity is not a live one of this tenant: another
 * tenant's id, a soft-deleted one, or none at all, so the caller can refuse instead of reporting
 * a note that went nowhere.
 */
export async function createOpportunityNote(
  tx: TenantTx,
  input: { tenantId: string; opportunityId: string; authorUserId: string; text: string },
): Promise<NoteEntry | null> {
  const opportunity = await tx.opportunity.findFirst({
    where: { id: input.opportunityId, tenantId: input.tenantId, deletedAt: null },
    select: { id: true },
  });
  if (!opportunity) return null;

  const row = await tx.opportunityNote.create({
    data: {
      tenantId: input.tenantId,
      opportunityId: opportunity.id,
      authorUserId: input.authorUserId,
      text: input.text,
    },
    select: NOTE_SELECT,
  });
  return toNoteEntry(row);
}
