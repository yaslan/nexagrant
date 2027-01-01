'use server';

import { withTenant } from '@/lib/db';
import { requireTenantAction } from '@/lib/tenant';
import { assertModuleWrite } from '@/lib/modules/access';
import { ModuleAccessError } from '@/lib/modules/access-error';
import { assertModuleWriteForTenant } from '@/lib/modules/tenant-access';
import type { PartnerLinkViewer } from '@/lib/modules/state-machine';
import { assertTenantWritable, PilotExpiredError } from '@/lib/billing/pilot';
import { revalidatePath } from 'next/cache';
import { hashSecretToken, secretTokenMatches } from '@/lib/secret-token';

import {
  ApplicationPartRow,
  PartBSectionItem,
  PartContent,
  SectionRevisionItem,
  SectionCommentItem,
  CollaboratorPresence,
  freshDefaultPartBSections,
  readPartContent,
} from '../types';
import { errorMessage } from '@/lib/errors';
import { isPresentId } from '@/lib/required-id';
import { isTenantLive } from '@/lib/tenant-liveness';

export type { 
  PartBSectionItem, 
  SectionRevisionItem, 
  SectionCommentItem, 
  CollaboratorPresence 
};


/**
 * M11 collaborative Part A/B editing.
 *
 * Every action here used to load its ApplicationPart with
 * `findUnique({ where: { id: partId } })` and write it back the same way — no
 * tenant anywhere — so a part id was enough to read another tenant's proposal
 * text, budget and comments, and to overwrite them. `createApplicationPart`
 * additionally took `tenantId` as an argument from the client.
 *
 * The tenant now comes from the session and both helpers below key on
 * `(id, tenantId)`. The consortium partner portal is the one session-less
 * caller; it has its own token-scoped entry point (`addBudgetLineByToken`),
 * where the magic token — not a session — is the credential.
 */

/**
 * Every column but `magicTokenHash` (ApplicationPartRow). Server actions return
 * the row they read, and that return value is serialised to the browser.
 */
const PART_ROW_SELECT = {
  id: true,
  tenantId: true,
  opportunityId: true,
  part: true,
  content: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** Loads a part the session tenant owns, or null. */
async function loadPart(tenantId: string, partId: string): Promise<ApplicationPartRow | null> {
  // Client-supplied: with `partId` missing, `findFirst` would return the
  // tenant's first part (TASK-MUN2KUHP1BP18).
  if (!isPresentId(partId)) return null;
  return withTenant<ApplicationPartRow | null>(tenantId, (tx) =>
    tx.applicationPart.findFirst({ where: { id: partId, tenantId }, select: PART_ROW_SELECT })
  );
}

/**
 * What a locked mutation decided. `write: false` leaves the row as it is (a refusal); `write: true`
 * stores `content` in the same transaction and returns `result`.
 */
type PartMutation<T> = { write: true; content: PartContent; result: T } | { write: false; result: T };

/**
 * Reads, checks and writes ONE part in ONE tenant transaction (NG-694, review R1).
 *
 * The row is locked `FOR UPDATE` (keyed on `(id, tenantId)`) before `mutate` runs, so every check
 * in it sees the committed content and the write lands on that same content: two editors cannot
 * both take a section lock, and a save cannot overwrite text another transaction committed in
 * between. `mutate` must be synchronous and must read the clock itself, after the lock is held.
 *
 * Returns `null` when the part is not in the tenant (or the id is absent), so callers keep their
 * `not_found` answer. Database errors propagate to each caller's own `try`.
 */
async function mutatePart<T>(
  tenantId: string,
  partId: string,
  mutate: (part: ApplicationPartRow, content: PartContent) => PartMutation<T>
): Promise<T | null> {
  // Client-supplied: an absent id must never reach the query (TASK-MUN2KUHP1BP18). A missing
  // `partId` would otherwise turn `where` into the whole tenant.
  if (!isPresentId(partId)) return null;
  return withTenant<T | null>(tenantId, async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "ApplicationPart" WHERE "id" = ${partId} AND "tenantId" = ${tenantId} FOR UPDATE`;
    if (locked.length === 0) return null;

    // Read after the lock: READ COMMITTED gives this statement the latest committed row.
    const part = await tx.applicationPart.findFirst({ where: { id: partId, tenantId }, select: PART_ROW_SELECT });
    if (!part) return null;

    const outcome = mutate(part, readPartContent(part.content));
    if (!outcome.write) return outcome.result;

    const saved = await tx.applicationPart.updateMany({
      where: { id: partId, tenantId },
      data: { content: outcome.content },
    });
    return saved.count > 0 ? outcome.result : null;
  });
}

export async function createApplicationPart(opportunityId: string, part: string) {
  const { tenantId } = await requireTenantAction({ can: 'edit_proposal' });
  await assertModuleWrite('M11');

  const createdPart = await withTenant<ApplicationPartRow | null>(tenantId, async (tx) => {
    // The opportunity must belong to this tenant; its id is guessable.
    const opp = await tx.opportunity.findFirst({
      where: { id: opportunityId, tenantId },
      select: { id: true },
    });
    if (!opp) return null;

    return tx.applicationPart.create({
      data: {
        tenantId,
        opportunityId,
        part,
        // No partner portal token yet: only its hash is ever stored, so the
        // link is issued on demand and shown once (issuePartnerPortalLink,
        // TASK-MULQLL2T8ZJX4).
        content: {
          budget: [],
          workPackages: [],
          sections: part === 'PART_B' ? freshDefaultPartBSections() : [],
          revisions: [],
          comments: [],
          presence: [],
        }
      },
      select: PART_ROW_SELECT,
    });
  });

  if (!createdPart) {
    throw new Error(`Opportunity ${opportunityId} not found in this workspace.`);
  }

  try {
    revalidatePath('/[locale]/(app)/[workspace]/opportunities/[id]/application', 'page');
  } catch {}

  return createdPart;
}

export async function getPartBData(partId: string) {
  const { tenantId } = await requireTenantAction({ readOnly: true });

  try {
    const part = await loadPart(tenantId, partId);
    if (part && part.content) {
      const content = readPartContent(part.content);
      if (!content.sections || content.sections.length === 0) {
        content.sections = freshDefaultPartBSections();
      }
      return {
        id: part.id,
        sections: (content.sections || freshDefaultPartBSections()) as PartBSectionItem[],
        revisions: (content.revisions || []) as SectionRevisionItem[],
        comments: (content.comments || []) as SectionCommentItem[],
        presence: (content.presence || []) as CollaboratorPresence[],
        workPackages: content.workPackages || [],
      };
    }
  } catch (e) {
    console.warn(`[m11 getPartBData] Fallback to default: ${errorMessage(e)}`);
  }

  return {
    id: partId,
    sections: freshDefaultPartBSections(),
    revisions: [],
    comments: [],
    presence: [],
    workPackages: [],
  };
}

/**
 * Who is editing, as the server knows it. Every lock, save and presence row written by this
 * module is attributed here, never to a value the browser sent (NG-694, NG-686): a request
 * from a session without a user id is refused by `requireTenantAction` (`TenantScopeError`).
 * The display name comes from the same session; the browser's copy is not trusted.
 */
async function requireSectionEditor() {
  const scope = await requireTenantAction({ can: 'edit_proposal' });
  await assertModuleWrite('M11');
  return { tenantId: scope.tenantId, userId: scope.userId, authorName: sessionAuthorName(scope) };
}

/**
 * The name written on a lock, a revision, a comment or a presence row. A session with neither a
 * name nor an email gives an empty display name (NG-694, O2); the user id is written instead, so
 * no lock or comment carries a blank author.
 */
function sessionAuthorName(scope: { displayName: string; userId: string }): string {
  return scope.displayName.trim() || scope.userId;
}

/** Why a section write was refused. The editor shows a translated text for each reason (NG-694). */
export type SectionWriteFailure = {
  success: false;
  reason: 'not_found' | 'locked' | 'db_error';
  /** With `reason: 'locked'`: the display name of the editor holding the lock (may be null). */
  lockedBy?: string | null;
};

const notFound: SectionWriteFailure = { success: false, reason: 'not_found' };
const dbError: SectionWriteFailure = { success: false, reason: 'db_error' };

/** A section lock is honoured for 60 s after it was taken. */
const SECTION_LOCK_TTL_MS = 60_000;

/** The sections a write works on. An empty stored list means defaults, as the read path does. */
function sectionsOf(content: PartContent): PartBSectionItem[] {
  return content.sections?.length ? content.sections : freshDefaultPartBSections();
}

/**
 * The other editor holding a section lock right now, or null. This is the one rule for lock
 * acquisition and for every write of section text (NG-694): a lock held by someone else for less
 * than 60 s refuses the write. An own, empty or expired lock does not.
 */
function lockHeldByOther(sec: PartBSectionItem, userId: string, nowMs: number): { name: string | null } | null {
  if (!sec.lockedBy || sec.lockedBy === userId || !sec.lockedAt) return null;
  const age = nowMs - new Date(sec.lockedAt).getTime();
  if (!(age < SECTION_LOCK_TTL_MS)) return null;
  return { name: sec.lockedByName ?? null };
}

export async function acquireSectionLock(
  partId: string,
  sectionKey: string,
  authorOrg: string
): Promise<{ success: true; lockedAt: string } | SectionWriteFailure> {
  const { tenantId, userId, authorName } = await requireSectionEditor();
  if (!isPresentId(partId)) return notFound;

  try {
    const outcome = await mutatePart<{ success: true; lockedAt: string } | SectionWriteFailure>(
      tenantId,
      partId,
      (_part, content) => {
        const sections = sectionsOf(content);
        const targetSec = sections.find((s) => s.key === sectionKey);
        if (!targetSec) return { write: false, result: notFound };

        const holder = lockHeldByOther(targetSec, userId, Date.now());
        if (holder) return { write: false, result: { success: false, reason: 'locked', lockedBy: holder.name } };

        const now = new Date().toISOString();
        targetSec.lockedBy = userId;
        targetSec.lockedByName = authorName;
        targetSec.lockedByOrg = authorOrg;
        targetSec.lockedAt = now;

        content.sections = sections;
        return { write: true, content, result: { success: true, lockedAt: now } };
      }
    );
    return outcome ?? notFound;
  } catch (e) {
    console.warn(`[m11 acquireSectionLock] DB bypass: ${errorMessage(e)}`);
    return dbError;
  }
}

export async function releaseSectionLock(
  partId: string,
  sectionKey: string
): Promise<{ success: true } | SectionWriteFailure> {
  const { tenantId, userId } = await requireSectionEditor();
  if (!isPresentId(partId)) return notFound;

  try {
    const outcome = await mutatePart<{ success: true } | SectionWriteFailure>(tenantId, partId, (_part, content) => {
      const sections = sectionsOf(content);
      const targetSec = sections.find((s) => s.key === sectionKey);
      if (!targetSec) return { write: false, result: notFound };

      // Only the holder (or nobody) can release. Another editor's lock is refused, not cleared.
      if (targetSec.lockedBy && targetSec.lockedBy !== userId) {
        return { write: false, result: { success: false, reason: 'locked', lockedBy: targetSec.lockedByName ?? null } };
      }
      targetSec.lockedBy = null;
      targetSec.lockedByName = null;
      targetSec.lockedByOrg = null;
      targetSec.lockedAt = null;

      content.sections = sections;
      return { write: true, content, result: { success: true } };
    });
    return outcome ?? notFound;
  } catch (e) {
    console.warn(`[m11 releaseSectionLock] DB bypass: ${errorMessage(e)}`);
    return dbError;
  }
}

export async function updateSectionContent(
  partId: string,
  sectionKey: string,
  newContent: string,
  authorOrg: string,
  changeSummary?: string
): Promise<{ success: true; timestamp: string; wordCount: number } | SectionWriteFailure> {
  const { tenantId, userId, authorName } = await requireSectionEditor();
  if (!isPresentId(partId)) return notFound;
  const wordCount = newContent.trim().split(/\s+/).filter(Boolean).length;

  try {
    const outcome = await mutatePart<{ success: true; timestamp: string; wordCount: number } | SectionWriteFailure>(
      tenantId,
      partId,
      (_part, content) => {
        const sections = sectionsOf(content);
        const revisions: SectionRevisionItem[] = content.revisions || [];

        const targetSec = sections.find((s) => s.key === sectionKey);
        if (!targetSec) return { write: false, result: notFound };

        // A fresh lock held by someone else refuses the save: nothing is written, the lock stays put.
        const holder = lockHeldByOther(targetSec, userId, Date.now());
        if (holder) return { write: false, result: { success: false, reason: 'locked', lockedBy: holder.name } };

        const now = new Date().toISOString();
        targetSec.content = newContent;
        targetSec.lastModifiedBy = authorName;
        targetSec.lastModifiedAt = now;
        targetSec.lockedBy = userId;
        targetSec.lockedByName = authorName;
        targetSec.lockedByOrg = authorOrg;
        targetSec.lockedAt = now;

        // Add revision record
        const revisionItem: SectionRevisionItem = {
          id: `rev-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
          sectionKey,
          authorName,
          authorOrg,
          timestamp: now,
          wordCount,
          summary: changeSummary || `${authorName} tarafından güncellendi (${wordCount} kelime)`,
          content: newContent,
        };

        // Keep last 30 revisions
        content.sections = sections;
        content.revisions = [revisionItem, ...revisions].slice(0, 30);
        return { write: true, content, result: { success: true, timestamp: now, wordCount } };
      }
    );
    return outcome ?? notFound;
  } catch (e) {
    console.warn(`[m11 updateSectionContent] DB bypass: ${errorMessage(e)}`);
    return dbError;
  }
}

/**
 * The comment's author is the session user (NG-694, B2): the browser can no longer name someone
 * else as the author.
 */
export async function addSectionComment(
  partId: string,
  sectionKey: string,
  authorOrg: string,
  text: string
): Promise<{ success: true; comment: SectionCommentItem } | SectionWriteFailure> {
  const { tenantId, authorName } = await requireSectionEditor();
  if (!isPresentId(partId)) return notFound;

  const newComment: SectionCommentItem = {
    id: `cmt-${Date.now()}`,
    sectionKey,
    authorName,
    authorOrg,
    timestamp: new Date().toISOString(),
    text,
    resolved: false,
  };

  try {
    const outcome = await mutatePart<{ success: true; comment: SectionCommentItem } | SectionWriteFailure>(
      tenantId,
      partId,
      (_part, content) => {
        const comments: SectionCommentItem[] = content.comments || [];
        content.comments = [newComment, ...comments];
        return { write: true, content, result: { success: true, comment: newComment } };
      }
    );
    return outcome ?? notFound;
  } catch (e) {
    console.warn(`[m11 addSectionComment] DB bypass: ${errorMessage(e)}`);
    return dbError;
  }
}

export async function resolveSectionComment(
  partId: string,
  sectionKey: string,
  commentId: string
): Promise<{ success: true } | SectionWriteFailure> {
  const { tenantId } = await requireTenantAction({ can: 'edit_proposal' });
  await assertModuleWrite('M11');
  if (!isPresentId(partId)) return notFound;

  try {
    const outcome = await mutatePart<{ success: true } | SectionWriteFailure>(tenantId, partId, (_part, content) => {
      const comments: SectionCommentItem[] = content.comments || [];
      const target = comments.find((c) => c.id === commentId);
      if (!target) return { write: false, result: notFound };
      target.resolved = !target.resolved;
      content.comments = comments;
      return { write: true, content, result: { success: true } };
    });
    return outcome ?? notFound;
  } catch (e) {
    console.warn(`[m11 resolveSectionComment] DB bypass: ${errorMessage(e)}`);
    return dbError;
  }
}

export async function restoreSectionRevision(
  partId: string,
  sectionKey: string,
  revisionId: string
): Promise<{ success: true; content: string } | SectionWriteFailure> {
  const { tenantId, userId } = await requireTenantAction({ can: 'edit_proposal' });
  await assertModuleWrite('M11');
  if (!isPresentId(partId)) return notFound;

  try {
    const outcome = await mutatePart<{ success: true; content: string } | SectionWriteFailure>(
      tenantId,
      partId,
      (_part, content) => {
        const sections = sectionsOf(content);
        const revisions: SectionRevisionItem[] = content.revisions || [];

        const targetRev = revisions.find((r) => r.id === revisionId && r.sectionKey === sectionKey);
        const targetSec = sections.find((s) => s.key === sectionKey);
        if (!targetRev || !targetSec) return { write: false, result: notFound };

        // A restore replaces the section text, so it obeys the same lock rule as a save (NG-694).
        const holder = lockHeldByOther(targetSec, userId, Date.now());
        if (holder) return { write: false, result: { success: false, reason: 'locked', lockedBy: holder.name } };

        targetSec.content = targetRev.content;
        targetSec.lastModifiedBy = `Geri Yüklendi (${targetRev.authorName})`;
        targetSec.lastModifiedAt = new Date().toISOString();

        content.sections = sections;
        return { write: true, content, result: { success: true, content: targetRev.content } };
      }
    );
    return outcome ?? notFound;
  } catch (e) {
    console.warn(`[m11 restoreSectionRevision] DB bypass: ${errorMessage(e)}`);
    return dbError;
  }
}

export async function updatePresenceHeartbeat(partId: string, authorOrg: string, activeSection: string) {
  // Not `readOnly`: the heartbeat writes the part's whole `content` back
  // (`mutatePart`), so an expired pilot is refused before the read. The
  // editor stops beating on that refusal (TASK-MUN4H2RL79D8B, N-2). The same
  // write needs `edit_proposal` (TASK-MUN80UOUPB2A4); a role without it is
  // refused too, and the editor stops on that as well.
  const scope = await requireTenantAction({ can: 'edit_proposal' });
  const { tenantId, userId } = scope;
  const authorName = sessionAuthorName(scope);
  await assertModuleWrite('M11');

  const colors = ['#3B82F6', '#10B981', '#8B5CF6', '#F59E0B', '#EC4899', '#06B6D4'];
  const hash = Math.abs(authorName.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0));
  const userColor = colors[hash % colors.length] || '#3B82F6';

  const presenceItem: CollaboratorPresence = {
    userId,
    name: authorName,
    org: authorOrg,
    color: userColor,
    activeSection,
    lastSeenAt: new Date().toISOString(),
  };

  try {
    // Merged under the row lock: a beat never writes back a stale copy of another editor's text.
    const presenceList = await mutatePart<CollaboratorPresence[]>(tenantId, partId, (_part, content) => {
      // Filter out stale (>90s) and current user
      const now = Date.now();
      const others = (content.presence || []).filter(
        (p) => p.userId !== userId && (now - new Date(p.lastSeenAt).getTime()) < 90000
      );
      others.push(presenceItem);
      content.presence = others;
      return { write: true, content, result: others };
    });
    if (presenceList) return presenceList;
  } catch (e) {
    console.warn(`[m11 updatePresenceHeartbeat] DB bypass: ${errorMessage(e)}`);
  }

  return [presenceItem];
}

export async function generateSectionDraftAi(
  partId: string,
  sectionKey: string,
  sectionTitle: string,
  topicTitle: string,
  focusNotes: string = ''
) {
  // No data and no cost today (a fixed template), but it is an unauthenticated
  // endpoint the moment a real model call lands here (TASK-MUMJ2ERCFP964).
  await requireTenantAction({ readOnly: true });
  await assertModuleWrite('M11');
  // Horizon Europe Section Prompt Generator logic
  const generatedDraft = `### ${sectionTitle}

#### 1. Strategic Relevance & Technical Concept
Under the scope of **${topicTitle}**, the proposed research addresses critical technological bottlenecks through an interdisciplinary approach.

${focusNotes ? `*Key Co-Author Focus Notes:* ${focusNotes}\n` : ''}
1. **Ambition Beyond State-of-the-Art:** Integrating proprietary breakthrough architectures to solve the fundamental trade-off between energy efficiency and operational reliability.
2. **Scientific Methodology:** Rigorous multiscale experimental protocols coupled with high-fidelity validation loops.
3. **Consortium Synergy:** Direct leveraging of complementary partner infrastructure across laboratories, pilot lines, and industrial deployment testbeds.

#### 2. Key Performance Indicators & Target Outcomes
- **KPI-1:** 35% enhancement in thermal throughput compared to standard benchmarks.
- **KPI-2:** Verification across minimum 3 validated industrial operational pilot envelopes.
- **KPI-3:** 100% compliance with open science and FAIR data governance mandates.`;

  return generatedDraft;
}

/**
 * The lump-sum arithmetic, kept out of the exported action so the partner
 * portal (`addBudgetLineByToken`, no session) can price a line without the
 * session check the public action needs.
 */
function lumpSumTotal(
  personMonths: number,
  countryCoefficient: number,
  subcontractingCost: number,
  travelCost: number
): number {
  const BASE_MONTHLY_RATE = 5500;
  const directPersonnelCosts = BASE_MONTHLY_RATE * personMonths * countryCoefficient;
  const directOtherCosts = travelCost;
  const indirectCosts = (directPersonnelCosts + directOtherCosts) * 0.25;
  const totalRequestedBudget = directPersonnelCosts + directOtherCosts + indirectCosts + subcontractingCost;

  return Math.round(totalRequestedBudget);
}

export async function calculateLumpSumBudget(
  personMonths: number,
  countryCoefficient: number = 1.0,
  subcontractingCost: number = 0,
  travelCost: number = 0
) {
  // Arithmetic only, but a server action is a public HTTP entry point; the
  // session check keeps it in line with every other M11 action (TASK-MUMJ2ERCFP964).
  await requireTenantAction({ readOnly: true });
  return lumpSumTotal(personMonths, countryCoefficient, subcontractingCost, travelCost);
}

export async function addBudgetLine(
  partId: string,
  partnerName: string,
  pm: number,
  countryCoefficient: number = 1.0,
  subcontracting: number = 0,
  travel: number = 0
) {
  const { tenantId } = await requireTenantAction({ can: 'edit_proposal' });
  await assertModuleWrite('M11');
  const requestedTotal = lumpSumTotal(pm, countryCoefficient, subcontracting, travel);

  let updatedPart: ApplicationPartRow | null = null;
  try {
    updatedPart = await mutatePart<ApplicationPartRow>(tenantId, partId, (part, content) => {
      content.budget = content.budget || [];
      content.budget.push({
        partnerName,
        personMonths: pm,
        countryCoefficient,
        subcontractingCost: subcontracting,
        travelCost: travel,
        requestedTotal
      });
      return { write: true, content, result: { ...part, content } };
    });
  } catch (e) {
    console.warn(`[m11 addBudgetLine] DB update bypassed: ${errorMessage(e)}`);
  }

  try {
    revalidatePath('/[locale]/(app)/[workspace]/opportunities/[id]/application', 'page');
  } catch {}

  return updatedPart;
}

export async function addWorkPackage(
  partId: string,
  wpData: {
    code: string;
    title: string;
    leadPartner: string;
    startMonth: number;
    endMonth: number;
    deliverables?: string[];
  }
) {
  const { tenantId } = await requireTenantAction({ can: 'edit_proposal' });
  await assertModuleWrite('M11');

  let updatedPart: ApplicationPartRow | null = null;
  try {
    updatedPart = await mutatePart<ApplicationPartRow>(tenantId, partId, (part, content) => {
      content.workPackages = content.workPackages || [];
      content.workPackages.push({
        code: wpData.code,
        title: wpData.title,
        leadPartner: wpData.leadPartner,
        startMonth: wpData.startMonth,
        endMonth: wpData.endMonth,
        deliverables: wpData.deliverables || []
      });
      return { write: true, content, result: { ...part, content } };
    });
  } catch (e) {
    console.warn(`[m11 addWorkPackage] DB update bypassed: ${errorMessage(e)}`);
  }

  try {
    revalidatePath('/[locale]/(app)/[workspace]/opportunities/[id]/application', 'page');
  } catch {}

  return updatedPart;
}

/**
 * Consortium partner portal entry point.
 *
 * The partner has no NexaGrant session: the 32-byte magic token in the URL *is*
 * the credential, and the tenant is whatever the matching row says. This is the
 * only place an ApplicationPart is resolved without a session, and it is
 * deliberately narrow — token only, Part A only, budget lines only.
 */
/** The partner is not a member of the tenant: no role, not staff. Used only for the module status read. */
// NG-675 (review 4, bulgu 1): the token link is the partner's authority, so the status
// gate opens PILOT for it (state-machine.ts PartnerLinkViewer). No manager role is given.
const PARTNER_VIEWER: PartnerLinkViewer = {
  kind: 'partner-link',
  role: 'PARTNER',
  isPlatformAdmin: false,
  isPartnerLink: true,
};

export async function addBudgetLineByToken(
  magicToken: string,
  partnerName: string,
  pm: number,
  countryCoefficient: number = 1.0,
  subcontracting: number = 0,
  travel: number = 0
) {
  if (!magicToken || !partnerName || !Number.isFinite(pm)) {
    return { success: false };
  }

  const requestedTotal = lumpSumTotal(pm, countryCoefficient, subcontracting, travel);

  const { withSystemScope } = await import('@/lib/system-scope');

  // Resolved by token, then re-scoped to that row's own tenant for the write.
  // The token is the only credential a partner has — there is no session and no
  // tenant to scope to until this row comes back — so the read runs on the
  // sanctioned cross-tenant path. Under `fabrika_app` an unscoped read returns
  // nothing and every partner link 404s.
  //
  // A soft-deleted tenant (in its hold before the purge) takes no partner
  // writes: the link resolves to nothing, exactly like an unknown token, and
  // works again if the deletion is cancelled (TASK-MUO4GO5ARDY2W).
  const part = await withSystemScope('tenant-discovery', 'm11.partByMagicToken', async (tx) => {
    const row = await tx.applicationPart.findUnique({
      where: { magicTokenHash: hashSecretToken(magicToken) },
      select: { id: true, tenantId: true, part: true, content: true, magicTokenHash: true },
    });
    return row && (await isTenantLive(tx, row.tenantId)) ? row : null;
  });

  // Only SHA-256(token) is stored (TASK-MULQLL2T8ZJX4); the row found by that
  // hash is re-checked in constant time before anything is written.
  if (!part || part.part !== 'PART_A' || !secretTokenMatches(magicToken, part.magicTokenHash)) {
    return { success: false };
  }

  // No session here, so `requireTenantAction` — which makes an expired free
  // pilot read-only for every other action — never runs. The token's tenant
  // gets the same gate (TASK-MUMABL78X5JLX, review B-1): a partner link handed
  // out during the pilot must not keep writing into the workspace after it.
  // NG-675: the same for the module. The partner has no session, so the module is read for the
  // token's tenant. A closed module (or a plan that reads only) refuses here, and the partner
  // gets the same `{ success: false }` as a dead link: nothing about the module leaks.
  try {
    await assertTenantWritable(part.tenantId);
    await assertModuleWriteForTenant(part.tenantId, 'M11', PARTNER_VIEWER);
  } catch (e) {
    if (e instanceof PilotExpiredError || e instanceof ModuleAccessError) return { success: false };
    throw e;
  }

  // The budget line is appended to the content read under the row lock, in the same transaction
  // as the write (NG-694): a section save that commits meanwhile is not overwritten, and this line
  // is not lost to it. The tenant comes from the token's row, as the token lookup above did.
  const saved = await mutatePart<boolean>(part.tenantId, part.id, (_row, content) => {
    content.budget = content.budget || [];
    content.budget.push({
      partnerName,
      personMonths: pm,
      countryCoefficient,
      subcontractingCost: subcontracting,
      travelCost: travel,
      requestedTotal,
    });
    return { write: true, content, result: true };
  });

  try {
    revalidatePath('/portal/partner/[token]', 'page');
  } catch {}

  return { success: saved === true, requestedTotal };
}
