'use server';

import { withTenant } from '@/lib/db';
import { ForbiddenRoleError, requireTenantAction } from '@/lib/tenant';
import { isPresentId } from '@/lib/required-id';
import { detectConflicts } from '@/lib/scoring/consortium';
import { emptySeatMatchReason, generateSeatCandidates, type SeatMatchEmptyReason } from '@/modules/m8/server/matching';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { errorMessage } from '@/lib/errors';
import {
  CONFIRM_SEAT_PERMISSION,
  canConfirmSeat,
  canDeclineSeat,
  inviteSeatCandidate,
} from '@/modules/m8/server/seat-transitions';
import {
  confirmSeatAssignment,
  declineSeatInvitation,
  recordSeatNdaAction,
  withdrawSeatMemberAction,
  type SeatMemberRecordResult,
} from '@/modules/m8/server/actions';
import {
  markOutreachStepSent as markOutreachStepSentRow,
  returnOutreachStepToDraft as returnOutreachStepToDraftRow,
} from '@/modules/m8/server/outreach-sent';
import { canSendFirstMessage } from './first-message-control';
import { assertModuleAccess, assertModuleWrite } from '@/lib/modules/access';
import {
  SEAT_CONFIRM_CONFLICT_CODE,
  SEAT_NOT_CONFIRMABLE_CODE,
  SeatConfirmConflictError,
  SeatNotConfirmableError,
  type SeatConfirmErrorCode,
} from '@/modules/m8/server/errors';

/**
 * M8 consortium seats.
 *
 * Every action here used to resolve its tenant as
 * `session.tenantId ?? prisma.tenant.findFirst()` — the first row in the table,
 * which is whichever tenant happened to be seeded first — and then queried
 * seats by `id` alone. A seat id from another tenant was therefore readable and
 * writable. The tenant now comes from `requireTenantAction()` and every query
 * runs inside `withTenant`, matched on `(id, tenantId)`.
 */

const PIPELINE_PATH = '/[locale]/(app)/[workspace]/pipeline';

export type ConfirmSeatResult = { ok: true } | { ok: false; code: SeatConfirmErrorCode };

/**
 * The confirmation button: "the organisation confirmed its participation".
 *
 * The conflict and seat rules are `confirmSeatAssignment`'s; nothing is decided here. Its two
 * refusals the user can act on become codes, because Next hides a thrown message in production. A
 * role or pilot refusal leaves as it came, with the digest the screen reads. The role line asks the
 * same `canConfirmSeat`: the RBAC guard requires to see it in the file that exports the action.
 */
export async function confirmSeat(seatId: string, opportunityId: string, organizationId: string): Promise<ConfirmSeatResult> {
  const { role } = await requireTenantAction();
  if (!canConfirmSeat(role)) throw new ForbiddenRoleError(CONFIRM_SEAT_PERMISSION);
  // NG-555 (Ö-4): M8 off or outside the plan refuses before the seat is confirmed.
  await assertModuleWrite('M8');
  try {
    await confirmSeatAssignment(seatId, opportunityId, organizationId);
  } catch (err) {
    if (err instanceof SeatConfirmConflictError) return { ok: false, code: SEAT_CONFIRM_CONFLICT_CODE };
    if (err instanceof SeatNotConfirmableError) return { ok: false, code: SEAT_NOT_CONFIRMABLE_CODE };
    throw err;
  }
  revalidatePath(PIPELINE_PATH, 'page');
  return { ok: true };
}

/**
 * NG-420 (NG-53 K2-1): the "Reddetti olarak işaretle" button. The organisation the button names must
 * be the one invited to the seat; the rules are `declineSeatInvitation`'s. Every refusal reads as one
 * message on screen, because each means the same thing to the user: the seat is no longer invited, so
 * nothing was declined. The role line asks the same `canDeclineSeat` as the action.
 */
const SEAT_NOT_DECLINABLE_CODE = 'seatNotDeclinable' as const;

export type DeclineSeatResult = { ok: true } | { ok: false; code: typeof SEAT_NOT_DECLINABLE_CODE };

export async function declineSeat(seatId: string, opportunityId: string, organizationId: string): Promise<DeclineSeatResult> {
  const { role } = await requireTenantAction();
  if (!canDeclineSeat(role)) throw new ForbiddenRoleError(CONFIRM_SEAT_PERMISSION);
  // NG-555 (Ö-4): M8 off or outside the plan refuses before the invitation is declined.
  await assertModuleWrite('M8');
  const answer = await declineSeatInvitation({ seatId, opportunityId, expectedOrganizationId: organizationId });
  if (!answer.ok) return { ok: false, code: SEAT_NOT_DECLINABLE_CODE };
  revalidatePath(PIPELINE_PATH, 'page');
  return { ok: true };
}

/**
 * NG-19 (FE-3.3): the "Gönderdim" button on a DRAFTED follow-up. The user sent the mail from their
 * own program; this records it (DRAFTED → SENT) and sends nothing. The door is the same role that may
 * send a first message (`canSendFirstMessage`, rbac `send_first_message`): a role outside it gets a
 * refusal, not a silent no-op. A step that is no longer markable (seat moved, already marked) gets
 * one code on screen. The role line asks the same `canSendFirstMessage` the page asks (NG-539 Ö-1), and
 * the signed-in user is the actor of the audit row the mark writes (NG-539).
 */
const OUTREACH_NOT_MARKABLE_CODE = 'outreachNotMarkable' as const;

export type MarkOutreachSentResult = { ok: true } | { ok: false; code: typeof OUTREACH_NOT_MARKABLE_CODE };

export async function markOutreachStepSentAction(stepId: string): Promise<MarkOutreachSentResult> {
  const { tenantId, userId, role } = await requireTenantAction();
  if (!canSendFirstMessage(role)) throw new ForbiddenRoleError('send_first_message');
  // Module gate (CLAUDE.md §3-4; FO-41 write): M8 off, or outside the plan, refuses before the row is touched.
  await assertModuleWrite('M8');
  // Input check (CLAUDE.md: Zod at the server action). A malformed id is "not markable", not a thrown error.
  const id = z.string().min(1).max(64).safeParse(stepId);
  if (!id.success) return { ok: false, code: OUTREACH_NOT_MARKABLE_CODE };
  const result = await withTenant(tenantId, (tx) =>
    markOutreachStepSentRow(tx, { tenantId, stepId, actorId: userId, now: new Date() }),
  );
  if (result !== 'marked') return { ok: false, code: OUTREACH_NOT_MARKABLE_CODE };
  revalidatePath(PIPELINE_PATH, 'page');
  return { ok: true };
}

/**
 * NG-577 "Taslağa al": the app's mail could not be confirmed and the user says it did not go out. The
 * step becomes a draft again; nothing is sent. Same doors as "Gönderdim": whoever may say "it went
 * out" may say "it did not".
 */
const OUTREACH_NOT_RETURNABLE_CODE = 'outreachNotReturnable' as const;

export type ReturnOutreachToDraftResult = { ok: true } | { ok: false; code: typeof OUTREACH_NOT_RETURNABLE_CODE };

export async function returnOutreachStepToDraftAction(stepId: string): Promise<ReturnOutreachToDraftResult> {
  const { tenantId, userId, role } = await requireTenantAction();
  if (!canSendFirstMessage(role)) throw new ForbiddenRoleError('send_first_message');
  await assertModuleWrite('M8');
  const id = z.string().min(1).max(64).safeParse(stepId);
  if (!id.success) return { ok: false, code: OUTREACH_NOT_RETURNABLE_CODE };
  const result = await withTenant(tenantId, (tx) =>
    returnOutreachStepToDraftRow(tx, { tenantId, stepId: id.data, actorId: userId, now: new Date() }),
  );
  if (result !== 'returned') return { ok: false, code: OUTREACH_NOT_RETURNABLE_CODE };
  revalidatePath(PIPELINE_PATH, 'page');
  return { ok: true };
}

export async function addSeat(opportunityId: string, roleKey: string, required: boolean = true) {
  const { tenantId } = await requireTenantAction({ can: 'manage_workspaces' });
  // NG-555 (Ö-4): M8 off or outside the plan refuses before the seat is created.
  await assertModuleWrite('M8');

  const seat = await withTenant(tenantId, async (tx) => {
    // The opportunity must belong to this tenant; an id is guessable.
    const opp = await tx.opportunity.findFirst({
      where: { id: opportunityId, tenantId },
      select: { id: true },
    });
    if (!opp) return null;

    return tx.consortiumSeat.create({
      data: {
        tenantId,
        opportunityId,
        roleKey,
        required,
        status: 'OPEN',
      },
    });
  });

  if (!seat) {
    throw new Error(`Opportunity ${opportunityId} not found in this workspace.`);
  }

  revalidatePath(PIPELINE_PATH, 'page');
  return seat;
}

export type FoundCandidate = {
  id: string;
  seatId: string;
  organizationId: string;
  rank: number;
  score: number;
  breakdown: Record<string, unknown>;
};

/**
 * `reason` is set only when `candidates` is empty after the matcher ran (NG-457): an empty list
 * alone could not tell "import CORDIS first" from "nobody fits this seat", and the screen drew
 * nothing for either. A refused seat id is `reason: null`: nothing ran, so there is nothing to say.
 */
export type FindCandidatesResult = { candidates: FoundCandidate[]; reason: SeatMatchEmptyReason | null };

export async function findCandidates(seatId: string): Promise<FindCandidatesResult> {
  // Not `readOnly`: the scorer deletes the seat's SeatCandidate rows and writes
  // new ones, and the flag only skips the pilot check. An expired pilot is
  // refused here, before anything is read or deleted (TASK-MUN3W76B4XEJE; the
  // M8 twin is İNCELEME-30 B-1).
  const { tenantId } = await requireTenantAction({ can: 'manage_workspaces' });
  // NG-555 (Ö-4, same class): M8 off refuses before the seat's candidates are deleted and rewritten.
  await assertModuleWrite('M8');
  // Client-supplied: with `seatId` missing the lookup finds any seat and the
  // scorer's clear wipes every seat's candidates (TASK-MUN2KUHP1BP18).
  if (!isPresentId(seatId)) return { candidates: [], reason: null };

  const seat = await withTenant<{ id: string; opportunityId: string } | null>(tenantId, (tx) =>
    tx.consortiumSeat.findFirst({
      where: { id: seatId, tenantId },
      select: { id: true, opportunityId: true },
    })
  );

  if (!seat) return { candidates: [], reason: null };

  // K-579560=A: the button runs the M8 matcher, the same rule and the same
  // SeatCandidate writes as the M8 "Aday Bul" (matching.ts `runSeatMatch`), so one
  // seat gets the same candidates, scores and order on both screens.
  const created = await generateSeatCandidates(seat.opportunityId, seatId, tenantId, 5);

  revalidatePath(PIPELINE_PATH, 'page');
  if (created.length === 0) {
    const reason = await withTenant<SeatMatchEmptyReason>(tenantId, (tx) =>
      emptySeatMatchReason(tx, { opportunityId: seat.opportunityId, tenantId })
    );
    return { candidates: [], reason };
  }
  return {
    candidates: created.map((row) => ({
      id: row.id,
      seatId: row.seatId,
      // The matcher only writes rows with an organisation (runSeatMatch takes them from CORDIS).
      organizationId: row.organizationId as string,
      rank: row.rank,
      score: row.score,
      breakdown: row.breakdown as Record<string, unknown>,
    })),
    reason: null,
  };
}

export async function assignSeat(seatId: string, organizationId: string) {
  const { tenantId } = await requireTenantAction({ can: 'manage_workspaces' });
  // NG-555 (Ö-4): M8 off or outside the plan refuses before the candidate is invited.
  await assertModuleWrite('M8');
  // Client-supplied: Prisma drops an `undefined` key from `where` (TASK-MUN2KUHP1BP18).
  if (!isPresentId(seatId)) return { success: false };

  // The organisation must be one of this seat's candidates and a confirmed seat
  // is not overwritten; any PIC the client made up used to be written as
  // INVITED (TASK-MUN509G2ICKWI). The write is `updateMany` on (id, tenantId).
  const updated = await withTenant<number>(tenantId, (tx) =>
    inviteSeatCandidate(tx, { tenantId, seatId, organizationId })
  );

  revalidatePath(PIPELINE_PATH, 'page');
  return { success: updated > 0 };
}

export async function getConflicts(opportunityId: string) {
  const { tenantId } = await requireTenantAction({ readOnly: true });
  // NG-559 (REVIEW-NG555-crw5 Ö-6): a read is gated too. M8 off or outside the plan: no conflict data.
  await assertModuleAccess('M8');

  const opp = await withTenant<{ id: string } | null>(tenantId, (tx) =>
    tx.opportunity.findFirst({
      where: { id: opportunityId, tenantId },
      select: { id: true },
    })
  );
  if (!opp) return [];

  try {
    return await detectConflicts(opportunityId, tenantId);
  } catch (e) {
    console.warn(`[getConflicts] error for ${opportunityId}: ${errorMessage(e)}`);
    return [];
  }
}

/**
 * NG-390 (K-589950 = A): the "NDA imzalandı" button of a seated member. The role line asks the same
 * `canConfirmSeat` as the action; the rule is the action's (m8 seat-member-records.ts). The organisation
 * the button names must still be the seat's member (`expectedOrganizationId`).
 */
export async function recordNdaForSeat(
  seatId: string,
  opportunityId: string,
  organizationId: string,
): Promise<SeatMemberRecordResult> {
  const { role } = await requireTenantAction();
  if (!canConfirmSeat(role)) throw new ForbiddenRoleError(CONFIRM_SEAT_PERMISSION);
  // NG-555 (Ö-4): M8 off or outside the plan refuses before the NDA is recorded.
  await assertModuleWrite('M8');
  return recordSeatNdaAction({ seatId, opportunityId, expectedOrganizationId: organizationId });
}

/**
 * NG-390 (K-589952 = A): the "Çekildi olarak işaretle" action. Takes the reason the member gave; the
 * rules (seat reopens, withdrawal kept, G1 re-run) are the m8 action's.
 */
export async function withdrawMemberFromSeat(
  seatId: string,
  opportunityId: string,
  organizationId: string,
  reason: string,
): Promise<SeatMemberRecordResult> {
  const { role } = await requireTenantAction();
  if (!canConfirmSeat(role)) throw new ForbiddenRoleError(CONFIRM_SEAT_PERMISSION);
  // NG-555 (Ö-4): M8 off or outside the plan refuses before the withdrawal is recorded.
  await assertModuleWrite('M8');
  const answer = await withdrawSeatMemberAction({ seatId, opportunityId, expectedOrganizationId: organizationId, reason });
  if (answer.ok) revalidatePath(PIPELINE_PATH, 'page');
  return answer;
}
