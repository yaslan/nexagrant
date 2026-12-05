import type { SeatStatus } from '@prisma/client';
import type { TenantTx } from '@/lib/db';
import { isPresentId } from '@/lib/required-id';
import { seatNamesMember } from '@/lib/gates/g1-consortium';

/**
 * NG-390 (K-589950 = A, K-589952 = A): the NDA of a seated member, and a member's withdrawal from
 * its seat. Both write the seat row only (ConsortiumSeat columns, no new table). The rules are here;
 * the actions (actions.ts) check the role and the input, and G1 is re-run by the withdrawal action
 * after this write commits (evaluateGate).
 *
 * Tenant rule: every write carries `tenantId` in its WHERE clause, and the seat is read by
 * `(id, opportunityId, tenantId)` first, so a seat of another tenant is "not found".
 */

/** The longest reason a withdrawal may carry. The screen shows it as plain text. */
export const WITHDRAWAL_REASON_MAX = 500;

export type RecordSeatNdaOutcome = 'recorded' | 'not_found' | 'not_member' | 'changed';

/**
 * Records that the seated member has signed the NDA. Refuses a seat that names no member: an NDA with
 * nobody to sign it would count for the next organisation. `expectedOrganizationId` narrows the write
 * to the member the screen showed, so an NDA recorded for an earlier member cannot land on a new one.
 */
export async function recordSeatNda(
  tx: TenantTx,
  args: {
    tenantId: string;
    seatId: string;
    opportunityId: string;
    userId: string;
    expectedOrganizationId?: string;
    now: Date;
  },
): Promise<RecordSeatNdaOutcome> {
  const { tenantId, seatId, opportunityId, userId, expectedOrganizationId, now } = args;
  if (!isPresentId(tenantId) || !isPresentId(seatId) || !isPresentId(opportunityId)) return 'not_found';

  const seat = await tx.consortiumSeat.findFirst({
    where: { id: seatId, opportunityId, tenantId },
    select: { organizationId: true, partnerOrgId: true },
  });
  if (!seat) return 'not_found';
  if (!seatNamesMember(seat)) return 'not_member';
  if (expectedOrganizationId !== undefined && expectedOrganizationId !== seat.organizationId) return 'changed';

  // The member read above stays in the WHERE clause: a member change between the read and this write
  // records nothing rather than an NDA for the organisation that now sits on the seat.
  const result = await tx.consortiumSeat.updateMany({
    where: {
      id: seatId,
      opportunityId,
      tenantId,
      organizationId: seat.organizationId,
      partnerOrgId: seat.partnerOrgId,
    },
    data: { ndaSignedAt: now, ndaSignedById: userId },
  });
  return result.count > 0 ? 'recorded' : 'changed';
}

export type WithdrawSeatMemberOutcome = 'withdrawn' | 'not_found' | 'not_member' | 'changed';

/** The seat statuses that hold a member who may withdraw (NG-390 B5). */
const WITHDRAWABLE_STATUSES: readonly SeatStatus[] = ['INVITED', 'CONFIRMED'];

/**
 * A member leaves the consortium: the seat reopens (OPEN), the member's columns are cleared, and the
 * withdrawal is kept on the seat (who, when, why, which organisation). The stage, the letter of intent,
 * the NDA and the agreed budget share belong to that member, so they are cleared with it (the same
 * rule as an invitation of another organisation, seat-transitions.ts).
 *
 * Idempotent in the sense that matters: a second call on an already-open seat finds no member and
 * writes nothing (`not_member`).
 */
export async function withdrawSeatMember(
  tx: TenantTx,
  args: {
    tenantId: string;
    seatId: string;
    opportunityId: string;
    userId: string;
    reason: string;
    expectedOrganizationId?: string;
    now: Date;
  },
): Promise<WithdrawSeatMemberOutcome> {
  const { tenantId, seatId, opportunityId, userId, reason, expectedOrganizationId, now } = args;
  if (!isPresentId(tenantId) || !isPresentId(seatId) || !isPresentId(opportunityId)) return 'not_found';

  const seat = await tx.consortiumSeat.findFirst({
    where: { id: seatId, opportunityId, tenantId },
    select: { organizationId: true, partnerOrgId: true, status: true },
  });
  if (!seat) return 'not_found';
  // NG-390 B5: only a seat that holds a member who can still withdraw. A DECLINED seat keeps its
  // organisation (the decline does not clear it), so the organisation alone does not make a member.
  if (!seatNamesMember(seat) || !WITHDRAWABLE_STATUSES.includes(seat.status)) return 'not_member';
  if (expectedOrganizationId !== undefined && expectedOrganizationId !== seat.organizationId) return 'changed';

  const result = await tx.consortiumSeat.updateMany({
    where: {
      id: seatId,
      opportunityId,
      tenantId,
      status: { in: [...WITHDRAWABLE_STATUSES] },
      organizationId: seat.organizationId,
      partnerOrgId: seat.partnerOrgId,
    },
    data: {
      status: 'OPEN',
      organizationId: null,
      partnerOrgId: null,
      memberStage: null,
      memberStageAt: null,
      loiReceivedAt: null,
      loiDocumentUrl: null,
      ndaSignedAt: null,
      ndaSignedById: null,
      withdrawnAt: now,
      withdrawalReason: reason,
      withdrawnById: userId,
      withdrawnOrganizationId: seat.organizationId,
      withdrawnPartnerOrgId: seat.partnerOrgId,
    },
  });
  if (result.count === 0) return 'changed';

  // The budget share is keyed to the seat, not to the member (seat-transitions.ts, NG-33 B-1).
  await tx.partnerBudgetShare.updateMany({
    where: { seatId, tenantId },
    data: { agreedAt: null, agreedById: null },
  });
  return 'withdrawn';
}
