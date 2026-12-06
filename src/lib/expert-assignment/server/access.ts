import { Role } from '@prisma/client';

import type { TenantTx } from '@/lib/db';

/**
 * NG-61 (Uzman, S1): the row half of "an expert reads and decides only what is assigned to them".
 * The role half is `can(role, 'view_assigned')` in src/lib/rbac.ts; this file never widens it.
 *
 * S1 decision 4 (K-patron 04.12.2026): this check narrows an expert to their rows, and every read
 * path that serves an expert must call it (tests/expert-assignment.live.test.ts keeps that honest).
 * NG-432 (S2) adds a second, independent layer in the database: the expert_self RLS policies in
 * prisma/rls.sql, active when the transaction names the user (`withTenant(..., { userId })`).
 */

/** One seat: a shared Call, or one tenant Opportunity. Exactly one of the two. */
export type AssignmentTarget = { callId: string } | { opportunityId: string };

/** The Prisma filter for one target. Pure. */
export function assignmentTargetWhere(target: AssignmentTarget): { callId: string } | { opportunityId: string } {
  return 'callId' in target ? { callId: target.callId } : { opportunityId: target.opportunityId };
}

/**
 * Pure rule behind {@link isAssigned}. A grant counts only while the assignment is live AND the
 * user's current membership role is EXPERT. A user whose role changed (EXPERT → MEMBER) keeps the
 * old row, and that row grants nothing (NG-61 test 6).
 */
export function isLiveExpertGrant(input: { revokedAt: Date | null; membershipRole: string | null | undefined }): boolean {
  return input.revokedAt === null && input.membershipRole === Role.EXPERT;
}

/**
 * True only when `userId` holds a live ExpertAssignment on `target` in `tenantId` and is an EXPERT
 * member of that tenant right now. Runs inside the caller's tenant transaction.
 */
export async function isAssigned(
  tx: TenantTx,
  tenantId: string,
  userId: string,
  target: AssignmentTarget
): Promise<boolean> {
  const row = await tx.expertAssignment.findFirst({
    where: { tenantId, userId, revokedAt: null, ...assignmentTargetWhere(target) },
    select: { revokedAt: true },
  });
  if (!row) return false;
  const membership = await tx.membership.findUnique({
    where: { tenantId_userId: { tenantId, userId } },
    select: { role: true },
  });
  return isLiveExpertGrant({ revokedAt: row.revokedAt, membershipRole: membership?.role });
}

/**
 * The panel door for an expert (NG-61 design §2.3, CRW-NG O1). A panel Reviewer seat is not enough
 * for an EXPERT: the opportunity needs its own live ExpertAssignment. Every other role passes
 * unchanged (GUEST_PARTNER and the rest keep the seat-only rule), and for them `opportunity` is
 * never read, so a caller may hand a lookup that costs a query only for an expert.
 *
 * `opportunity` is the opportunity id, or a lookup that resolves it (null = no such opportunity,
 * which refuses the expert).
 */
export async function passesExpertOpportunityGate(
  tx: TenantTx,
  input: {
    tenantId: string;
    userId: string;
    role: string;
    opportunity: string | (() => Promise<string | null>);
  }
): Promise<boolean> {
  if (input.role !== Role.EXPERT) return true;
  const opportunityId = typeof input.opportunity === 'string' ? input.opportunity : await input.opportunity();
  if (!opportunityId) return false;
  return isAssigned(tx, input.tenantId, input.userId, { opportunityId });
}

/**
 * The call ids an expert is seated on in this tenant (live rows only). Empty when the user is not an
 * EXPERT member any more. Used by the assigned-calls list.
 */
export async function assignedCallIds(tx: TenantTx, tenantId: string, userId: string): Promise<string[]> {
  const membership = await tx.membership.findUnique({
    where: { tenantId_userId: { tenantId, userId } },
    select: { role: true },
  });
  if (membership?.role !== Role.EXPERT) return [];
  const rows = await tx.expertAssignment.findMany({
    where: { tenantId, userId, revokedAt: null, callId: { not: null } },
    select: { callId: true },
    orderBy: { assignedAt: 'asc' },
  });
  return rows.map((r) => r.callId).filter((id): id is string => id !== null);
}
