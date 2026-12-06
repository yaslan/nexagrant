import { prisma, withTenant } from '@/lib/db';
import { parseTopicCode, resolveTopicByCode } from '@/lib/calls/resolve-topic';
import {
  prefillFromLiveTopic,
  prefillFromStoredTopic,
  type OpportunityPrefill,
} from '@/lib/calls/opportunity-prefill';
import { requireTenantPageRole } from '@/lib/page-role';
import KanbanBoard from './board';
import { getInMemoryOpportunities, type OpportunityItem } from '@/lib/k5-pipeline/pipelineStore';
import { findBoardOpportunities } from '@/lib/k5-pipeline/opportunity-notes';
import { errorMessage } from '@/lib/errors';
import { moduleGate } from '@/lib/modules/guard';
import { latestG0PassedByOpportunity } from '@/lib/gates/latest-g0-decision';

/**
 * Replaces each card's `g0Score` with the score that has a record behind it.
 *
 * `Opportunity.g0Score` is a cache of the canonical scorer's last run, and the board used to
 * draw it verbatim. Anything that ever put a number in that column — a seed literal, the old
 * `Math.random() * 15 + 80`, a hand-edited row — therefore appeared on screen as a triage
 * score, and an opportunity whose evidence cannot be scored at all wore a green "⭐ 92" here
 * while its own detail page said "Hesaplanamadı" (measured in
 * docs/agent-results/TASK-MTQ63RR8Z0G8E-blok-zincir-denet-i-2.md).
 *
 * `TopicMatch` is the record `persistG0` writes together with the per-criterion breakdown, so it
 * is the number CLAUDE.md §7 allows a user to read. A card with no such row carries no badge —
 * the honest state, and the one the detail page already renders as "not computed" with the
 * reasons attached.
 *
 * The lookup is by **opportunity**, which is the fix in TASK-MTQ63RR8Z0G8E: the evidence row used
 * to be keyed `[tenantId, topicId]` while `Opportunity.topicId` is not unique and the score is
 * opportunity-specific (`intendedRole` carries weight 10, that opportunity's `ConsortiumSeat`
 * rows another 12). Two opportunities on one topic therefore shared one row, and the board drew
 * the survivor on both cards: measured 44.9 (coordinator) and 48.23 (partner) on the same topic,
 * with both badges reading 48.23 while the coordinator's own detail page said 44.9.
 *
 * One batch query for the whole board, not one score computation per card: recomputing here
 * would be ~8 reads per opportunity on every board render.
 */
async function withEvidenceBackedScores(
  tenantId: string,
  opportunities: OpportunityItem[],
): Promise<OpportunityItem[]> {
  const ids = opportunities.map((o) => o.id);
  if (ids.length === 0) return opportunities;

  try {
    return await withTenant(tenantId, async (tx) => {
      const matches: { opportunityId: string | null; g0Score: number | null }[] =
        await tx.topicMatch.findMany({
          where: { tenantId, opportunityId: { in: ids } },
          select: { opportunityId: true, g0Score: true },
        });
      const scoreByOpportunityId = new Map(
        matches
          .filter((m): m is { opportunityId: string; g0Score: number | null } => !!m.opportunityId)
          .map((m) => [m.opportunityId, m.g0Score ?? null]),
      );

      // The badge's colour follows the last G0 decision, not the number: a refused opportunity
      // can carry a score above the triage line (NG-69). The latest decision counts, as in
      // `gates/evaluate.ts`; an erased row is no decision.
      const decisions: { opportunityId: string; passed: boolean }[] = await tx.gateDecision.findMany({
        where: { tenantId, opportunityId: { in: ids }, gate: 'G0', deletedAt: null },
        orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
        select: { opportunityId: true, passed: true },
      });
      const lastG0PassedByOpportunityId = latestG0PassedByOpportunity(decisions);

      return opportunities.map((o) => ({
        ...o,
        g0Score: scoreByOpportunityId.get(o.id) ?? null,
        g0Passed: lastG0PassedByOpportunityId.get(o.id) ?? null,
      }));
    });
  } catch (e) {
    // A failed lookup must not invent scores: the badge disappears, it does not fall back to
    // the column this function exists to stop trusting.
    console.warn(`[Pipeline] G0 evidence lookup bypassed: ${errorMessage(e)}`);
    return opportunities.map((o) => ({ ...o, g0Score: null, g0Passed: null }));
  }
}

/**
 * NG-454 — the create form's starting values when the board is opened from a call
 * (`?fromCall=<topic code>`). The code is Zod-validated (`parseTopicCode`); anything else is ignored
 * and never echoed. Title, deadline and budget come from the `Topic` row (stored now by exact-code
 * lookup when K1 has not stored it yet), never from the URL.
 */
async function prefillFromCall(raw: string | string[] | undefined): Promise<OpportunityPrefill | null> {
  if (raw === undefined) return null;
  const code = parseTopicCode(raw);
  if (!code) return null;
  try {
    const resolved = await resolveTopicByCode(code);
    if (resolved.kind === 'live') return prefillFromLiveTopic(resolved.topic);
    if (resolved.kind !== 'stored') return { status: resolved.kind, code };
    const topic = await prisma.topic.findFirst({
      where: { identifier: resolved.identifier },
      select: {
        identifier: true,
        title: true,
        nextDeadlineAt: true,
        deadlines: true,
        budgetPerProjectCents: true,
        call: { select: { currency: true } },
      },
    });
    return topic ? prefillFromStoredTopic(topic) : { status: 'not_found', code };
  } catch (e) {
    console.warn(`[Pipeline] call prefill for ${code} bypassed: ${errorMessage(e)}`);
    return { status: 'unavailable', code };
  }
}

export default async function PipelinePage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; workspace: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { locale, workspace } = await params;
  const { tenantId } = await requireTenantPageRole(locale, 'view_proposal');
  const locked = await moduleGate('M5', locale);
  if (locked) return locked;
  const prefill = await prefillFromCall((await searchParams)?.fromCall);

  // No `findFirst()` tenant fallback: an empty `where` on Opportunity returns
  // every tenant's pipeline, and `findFirst()` on Tenant hands the session an
  // arbitrary one.

  let dbOpportunities: OpportunityItem[] = [];
  try {
    // Live opportunities only (a soft-deleted one must leave the board), each with its notes from
    // `OpportunityNote` (NG-455): the card's note list and its count are what the database holds,
    // so a note posted before a reload is still there after it.
    dbOpportunities = await withTenant<OpportunityItem[]>(tenantId, (tx) => findBoardOpportunities(tx, tenantId));
  } catch (e) {
    console.warn(`[Pipeline] DB query bypassed: ${errorMessage(e)}`);
  }

  // The buffer only ever holds rows the database refused (see `createOpportunity`), so in the
  // normal case this loop adds nothing. Deduplicating by id is kept as a belt-and-braces guard,
  // but it is no longer what the board relies on: ids minted by the buffer and ids minted by
  // Prisma can never match, which is exactly how every opportunity used to be drawn twice.
  const inMemory = getInMemoryOpportunities(tenantId);
  const dbMap = new Map(dbOpportunities.map((o) => [o.id, o]));

  for (const item of inMemory) {
    if (!dbMap.has(item.id)) {
      dbMap.set(item.id, item);
    }
  }

  const merged = Array.from(dbMap.values()).sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );

  const opportunities = await withEvidenceBackedScores(tenantId, merged);

  return (
    <div className="max-w-[1600px] mx-auto py-8 sm:px-4">
      {/* The board never receives a tenantId: server actions read the tenant
          from the session, so a value travelling through the client would be
          an attacker-controlled input, not a fact. */}
      <KanbanBoard
        opportunities={opportunities}
        workspace={workspace}
        locale={locale}
        prefill={prefill}
      />
    </div>
  );
}
