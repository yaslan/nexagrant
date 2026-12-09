import type { TenantTx } from '@/lib/db';
import { asRole, can } from '@/lib/rbac';
import { isPresentId } from '@/lib/required-id';
import { visibleSeatCandidates } from '@/lib/scoring/seat-candidate-view';
import { startOutreachSeries, stopOutreachForSeat } from './outreach-schedule';

/**
 * Which consortium-seat writes the server allows, and to whom.
 *
 * The M8 matching page and the consortium page both invite a candidate to a
 * seat. Before TASK-MUN509G2ICKWI (İNCELEME-36 Y-1) both actions took the
 * organisation and — on the matching page — the status straight from the
 * client, with no role check: a MEMBER could post `CONFIRMED` with any made-up
 * PIC, and an invite could overwrite a seat another user had confirmed. The
 * rules now live here, next to neither action, so the two cannot drift apart.
 *
 * - Invite: a role with `manage_workspaces` (checked by the two actions,
 *   TASK-MUN80UOUPB2A4 — until then any tenant member), and only an organisation that is on this seat's
 *   own candidate list (`SeatCandidate`, tenant-scoped), and never over an
 *   organisation already confirmed on it. The status written is always `INVITED`.
 * - Confirm: only a role with `manage_approvals`, only an `INVITED` seat, and
 *   the organisation confirmed is the one already invited — the client names
 *   neither.
 */

/** Seat statuses an invite may replace. `CONFIRMED` is not one of them (unless the seat names no organisation). */
export const INVITABLE_SEAT_STATUSES = ['OPEN', 'CANDIDATE', 'INVITED', 'DECLINED'] as const;

/** The permission a role needs to move a seat from `INVITED` to `CONFIRMED`. */
export const CONFIRM_SEAT_PERMISSION = 'manage_approvals' as const;

export function canConfirmSeat(role: string | null | undefined): boolean {
  return can(asRole(role), CONFIRM_SEAT_PERMISSION);
}

/**
 * NG-420 (NG-53 K2-1): the invited organisation refused. Only the role that may confirm may record
 * it (`manage_approvals`): the confirmation and the refusal are the same decision, so they share a role.
 */
export function canDeclineSeat(role: string | null | undefined): boolean {
  return canConfirmSeat(role);
}

/**
 * Outcomes of `declineInvitedSeat`:
 * - `declined`: the seat was INVITED and is now DECLINED.
 * - `already`: the seat is DECLINED already. Nothing is written, so a second click has no effect.
 * - `not_invited`: the seat is in another state (OPEN, CANDIDATE, CONFIRMED). Nothing is written.
 * - `changed`: the caller named another organisation, or the seat moved between the read and the
 *   write. Nothing is written.
 * - `not_found`: no such seat in this tenant and opportunity.
 */
export type DeclineSeatOutcome = 'declined' | 'already' | 'not_invited' | 'changed' | 'not_found';

/**
 * Moves an `INVITED` seat to `DECLINED` and cancels the seat's pending follow-up steps in the same
 * transaction (`stopOutreachForSeat`, outcome `DECLINED`). The seat keeps its organisation: who
 * refused stays on the row, and a later invite replaces it (`INVITABLE_SEAT_STATUSES`).
 */
export async function declineInvitedSeat(
  tx: TenantTx,
  args: { tenantId: string; seatId: string; opportunityId: string; expectedOrganizationId?: string; now: Date }
): Promise<DeclineSeatOutcome> {
  const { tenantId, seatId, opportunityId, expectedOrganizationId, now } = args;
  if (!isPresentId(tenantId) || !isPresentId(seatId) || !isPresentId(opportunityId)) return 'not_found';

  const seat = await tx.consortiumSeat.findFirst({
    where: { id: seatId, opportunityId, tenantId },
    select: { status: true, organizationId: true },
  });
  if (!seat) return 'not_found';
  if (seat.status === 'DECLINED') return 'already';
  if (seat.status !== 'INVITED') return 'not_invited';
  if (expectedOrganizationId !== undefined && expectedOrganizationId !== seat.organizationId) return 'changed';

  // The status and organisation read above stay in the WHERE clause: a re-invite or a confirmation
  // between the read and this write declines nothing.
  const result = await tx.consortiumSeat.updateMany({
    where: { id: seatId, opportunityId, tenantId, status: 'INVITED', organizationId: seat.organizationId },
    data: { status: 'DECLINED' },
  });
  if (result.count === 0) return 'changed';

  // Same transaction as the seat write: the follow-up calendar stops with the refusal, not a run later.
  await stopOutreachForSeat(tx, { tenantId, seatId, outcome: 'DECLINED', now });
  return 'declined';
}

/**
 * Invites `organizationId` to the seat. Returns the number of seats written:
 * 0 when the seat is not in this tenant (or opportunity), already has a
 * confirmed organisation, or the organisation is not one of its candidates.
 */
export async function inviteSeatCandidate(
  tx: TenantTx,
  args: { tenantId: string; seatId: string; organizationId: string; opportunityId?: string; now?: Date }
): Promise<number> {
  const { tenantId, seatId, organizationId, opportunityId } = args;
  // Client-supplied (the callers pass them through): a missing id would drop
  // out of the `where` below (TASK-MUN2KUHP1BP18).
  if (!isPresentId(tenantId) || !isPresentId(seatId) || !isPresentId(organizationId)) return 0;
  const current = await tx.consortiumSeat.findFirst({
    where: { id: seatId, tenantId, ...(opportunityId !== undefined ? { opportunityId } : {}) },
    select: { id: true, organizationId: true },
  });
  if (!current) return 0;

  // NG-100 B-1: only a row the screens show can be offered (visibleSeatCandidates).
  const candidates = visibleSeatCandidates(
    await tx.seatCandidate.findMany({
      where: { tenantId, seatId, organizationId },
      select: { id: true, breakdown: true },
    }),
  );
  if (candidates.length === 0) return 0;

  // NG-364: the member stage and the letter of intent belong to the organisation that was on the
  // seat. Another organisation starts with neither, or G1 would count the former member's letter.
  const memberChanges = current.organizationId !== organizationId;

  // `updateMany` so the tenant — and the status rule — stay in the WHERE clause. The organisation
  // read above is in it too: if another invite seats someone else in between, this writes nothing
  // rather than keep (or clear) a stage that belongs to a third organisation.
  const result = await tx.consortiumSeat.updateMany({
    where: {
      id: seatId,
      tenantId,
      organizationId: current.organizationId,
      // A CONFIRMED seat with no organisation (seed data has these) confirms
      // nobody, so it may still be offered.
      OR: [{ status: { in: [...INVITABLE_SEAT_STATUSES] } }, { organizationId: null }],
    },
    data: {
      organizationId,
      status: 'INVITED',
      // NG-390: the NDA is the member's too; the next organisation signs its own.
      ...(memberChanges
        ? { memberStage: null, memberStageAt: null, loiReceivedAt: null, loiDocumentUrl: null, ndaSignedAt: null, ndaSignedById: null }
        : {}),
    },
  });
  // NG-33 B-1: the budget share is keyed to the seat, not to the member. An agreement the former
  // member gave does not carry to the next organisation (same rule as the letter of intent above).
  if (memberChanges && result.count > 0) {
    await tx.partnerBudgetShare.updateMany({
      where: { seatId, tenantId },
      data: { agreedAt: null, agreedById: null },
    });
  }
  // NG-53 (spec §6): the invitation opens its day 1/5/10/14 follow-up calendar in this same
  // transaction, after the UPDATE above has locked the seat row (outreach-schedule.ts).
  if (result.count > 0) {
    await startOutreachSeries(tx, { tenantId, seatId, organizationId, now: args.now ?? new Date() });
  }
  return result.count;
}
