import { Role } from '@prisma/client';

import type { TenantTx } from '@/lib/db';
import { requireActionId } from '@/lib/required-id';

import { isLiveExpertGrant } from './access';

/** AuditEvent type written when a member's removal closes live seats (NG-449). */
export const SEATS_REVOKED_ON_REMOVAL = 'expert.assignment.revoked_on_member_removal';

/**
 * NG-439: the tenant admin's half of NG-61. Seats an EXPERT member on a shared Call or on one of
 * the tenant's Opportunities, withdraws a seat, and switches the call eligibility approval on or
 * off. The role door (`manage_users`) is the caller's job (settings/experts/actions.ts); every
 * function here runs inside the caller's `withTenant` transaction and writes an AuditEvent only
 * when it changed something.
 *
 * Withdrawal never deletes: the row keeps `revokedAt` / `revokedById` as history, and a revoked
 * row grants nothing (`isLiveExpertGrant`). The partial unique indexes in add-expert-assignment.sql
 * keep one live seat per expert and target; a race past the pre-check below ends in P2002, which
 * the action maps to the same "already assigned" answer.
 */

export type AssignmentRefusal = 'notExpert' | 'targetNotFound' | 'alreadyAssigned';

export class AssignmentRefusedError extends Error {
  constructor(readonly reason: AssignmentRefusal) {
    super(`Expert assignment refused: ${reason}`);
    this.name = 'AssignmentRefusedError';
  }
}

export type AdminAssignmentTarget = { kind: 'call'; callIdentifier: string } | { kind: 'opportunity'; opportunityId: string };

export interface AssignExpertInput {
  tenantId: string;
  actorId: string;
  userId: string;
  target: AdminAssignmentTarget;
}

/** The EXPERT members of the tenant, the only users a seat may be given to. */
export async function listTenantExperts(
  tx: TenantTx,
  tenantId: string
): Promise<Array<{ userId: string; name: string | null; email: string }>> {
  const rows = await tx.membership.findMany({
    where: { tenantId, role: Role.EXPERT },
    select: { userId: true, user: { select: { name: true, email: true } } },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((r) => ({ userId: r.userId, name: r.user.name, email: r.user.email }));
}

export interface LiveAssignmentRow {
  id: string;
  userId: string;
  expertName: string | null;
  expertEmail: string;
  assignedAt: Date;
  call: { id: string; callIdentifier: string; title: string } | null;
  opportunity: { id: string; title: string } | null;
  eligibilityDecision: string | null;
  /** NG-449: false when the person is no longer an EXPERT member here (removed, or role changed). */
  isActiveExpert: boolean;
}

/**
 * Every live seat of the tenant, newest first. Revoked rows are history and are not listed. A seat
 * whose holder is no longer an EXPERT member is still listed (the admin can withdraw it) but comes
 * back with `isActiveExpert: false`, so the screen can mark it as inactive (NG-449, defence in depth).
 */
export async function listLiveAssignments(tx: TenantTx, tenantId: string): Promise<LiveAssignmentRow[]> {
  const rows = await tx.expertAssignment.findMany({
    where: { tenantId, revokedAt: null },
    select: {
      id: true,
      userId: true,
      assignedAt: true,
      eligibilityDecision: true,
      user: { select: { name: true, email: true } },
      call: { select: { id: true, callIdentifier: true, title: true } },
      opportunity: { select: { id: true, title: true } },
    },
    orderBy: { assignedAt: 'desc' },
  });
  const userIds = [...new Set(rows.map((r) => r.userId))];
  const memberships =
    userIds.length === 0
      ? []
      : await tx.membership.findMany({
          where: { tenantId, userId: { in: userIds } },
          select: { userId: true, role: true },
        });
  const roleByUser = new Map(memberships.map((m) => [m.userId, m.role]));
  return rows.map((r) => ({
    id: r.id,
    userId: r.userId,
    expertName: r.user.name,
    expertEmail: r.user.email,
    assignedAt: r.assignedAt,
    call: r.call,
    opportunity: r.opportunity,
    eligibilityDecision: r.eligibilityDecision,
    isActiveExpert: isLiveExpertGrant({ revokedAt: null, membershipRole: roleByUser.get(r.userId) }),
  }));
}

/**
 * Seats `userId` on the target. Refuses (writes nothing) when the user is not an EXPERT member of
 * this tenant right now, when the call / opportunity does not exist (an opportunity of another
 * tenant, or a soft-deleted one, counts as missing), or when a live seat is already there.
 * Returns the new assignment id.
 */
export async function assignExpert(tx: TenantTx, input: AssignExpertInput): Promise<string> {
  const tenantId = requireActionId(input.tenantId, 'tenantId');
  const userId = requireActionId(input.userId, 'userId');

  // NG-449 O-1: lock the membership row until this transaction ends. A member removal deletes the
  // same row (FOR UPDATE-class lock) and then closes live seats. With FOR SHARE, a removal that
  // commits first leaves no row here (refusal); a removal that comes later waits for this commit
  // and then closes the seat created below. A plain read would let the new seat survive the removal.
  const locked = await tx.$queryRaw<Array<{ role: Role }>>`
    SELECT "role" FROM "Membership" WHERE "tenantId" = ${tenantId} AND "userId" = ${userId} FOR SHARE
  `;
  if (locked[0]?.role !== Role.EXPERT) throw new AssignmentRefusedError('notExpert');

  let target: { callId: string } | { opportunityId: string };
  if (input.target.kind === 'call') {
    const callIdentifier = requireActionId(input.target.callIdentifier.trim(), 'callIdentifier');
    const call = await tx.call.findUnique({ where: { callIdentifier }, select: { id: true } });
    if (!call) throw new AssignmentRefusedError('targetNotFound');
    target = { callId: call.id };
  } else {
    const opportunityId = requireActionId(input.target.opportunityId, 'opportunityId');
    // Tenant-matched, not `findUnique`: the id comes from the browser and must not cross tenants.
    const opportunity = await tx.opportunity.findFirst({
      where: { id: opportunityId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!opportunity) throw new AssignmentRefusedError('targetNotFound');
    target = { opportunityId: opportunity.id };
  }

  const existing = await tx.expertAssignment.findFirst({
    where: { tenantId, userId, revokedAt: null, ...target },
    select: { id: true },
  });
  if (existing) throw new AssignmentRefusedError('alreadyAssigned');

  const row = await tx.expertAssignment.create({
    data: { tenantId, userId, assignedById: input.actorId, ...target },
    select: { id: true },
  });
  await tx.auditEvent.create({
    data: {
      tenantId,
      actorId: input.actorId,
      type: 'expert.assignment.created',
      target: row.id,
      data: { userId, ...target },
    },
  });
  return row.id;
}

/**
 * Withdraws one live seat of this tenant. False when there was nothing to withdraw (unknown id,
 * another tenant's row, already revoked): a second click leaves no second audit entry.
 */
export async function revokeExpertAssignment(
  tx: TenantTx,
  input: { tenantId: string; actorId: string; assignmentId: string; now?: Date }
): Promise<boolean> {
  const tenantId = requireActionId(input.tenantId, 'tenantId');
  const assignmentId = requireActionId(input.assignmentId, 'assignmentId');
  const updated = await tx.expertAssignment.updateMany({
    where: { id: assignmentId, tenantId, revokedAt: null },
    data: { revokedAt: input.now ?? new Date(), revokedById: input.actorId },
  });
  if (updated.count !== 1) return false;
  await tx.auditEvent.create({
    data: { tenantId, actorId: input.actorId, type: 'expert.assignment.revoked', target: assignmentId },
  });
  return true;
}

/**
 * NG-449: closes every live seat `userId` holds in this tenant, because the membership that made
 * the seat valid is going away (member removal). Same transaction as the caller's membership delete.
 * Rows are kept as history (revokedAt, revokedById = the actor); nothing is deleted. Writes one
 * AuditEvent, against the membership id, only when at least one seat closed; the audit row carries
 * the count and never the person's name or e-mail. Returns the number of seats closed.
 */
export async function revokeAllSeatsOf(
  tx: TenantTx,
  input: { tenantId: string; actorId: string; userId: string; membershipId: string; now?: Date }
): Promise<number> {
  const tenantId = requireActionId(input.tenantId, 'tenantId');
  const userId = requireActionId(input.userId, 'userId');
  const membershipId = requireActionId(input.membershipId, 'membershipId');
  const updated = await tx.expertAssignment.updateMany({
    where: { tenantId, userId, revokedAt: null },
    data: { revokedAt: input.now ?? new Date(), revokedById: input.actorId },
  });
  if (updated.count === 0) return 0;
  await tx.auditEvent.create({
    data: {
      tenantId,
      actorId: input.actorId,
      type: SEATS_REVOKED_ON_REMOVAL,
      target: membershipId,
      data: { count: updated.count },
    },
  });
  return updated.count;
}

export type EligibilitySettingResult = 'changed' | 'unchanged' | 'noProfile';

/**
 * Switches `TenantProfile.expertEligibilityApprovalEnabled`. A tenant with no profile row gets
 * `noProfile` and nothing is written: a profile row carries the texts the scorer reads, and this
 * switch must not invent them (settings/profile/actions.ts keeps the same rule).
 */
export async function setExpertEligibilityApproval(
  tx: TenantTx,
  input: { tenantId: string; actorId: string; enabled: boolean }
): Promise<EligibilitySettingResult> {
  const tenantId = requireActionId(input.tenantId, 'tenantId');
  const profile = await tx.tenantProfile.findUnique({
    where: { tenantId },
    select: { expertEligibilityApprovalEnabled: true },
  });
  if (!profile) return 'noProfile';
  if (profile.expertEligibilityApprovalEnabled === input.enabled) return 'unchanged';
  await tx.tenantProfile.update({
    where: { tenantId },
    data: { expertEligibilityApprovalEnabled: input.enabled },
  });
  await tx.auditEvent.create({
    data: {
      tenantId,
      actorId: input.actorId,
      type: 'expert.eligibility_approval.changed',
      data: { enabled: input.enabled },
    },
  });
  return 'changed';
}
