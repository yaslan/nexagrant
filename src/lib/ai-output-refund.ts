import { refundUndeliveredCallOutcome } from '@/lib/llm';
import {
  AiOutputNotSavedError,
  AiOutputSaveUnconfirmedError,
  type AiCreditOutcome,
} from '@/lib/ai-refund-note';

type RefundableCall = Parameters<typeof refundUndeliveredCallOutcome>[0];

/**
 * `already-saved`: the save committed, so the credit stands and the record exists (NG-698 review B-1).
 * `unconfirmed`: every write of the save ran, but the refund could not be checked, so the save may
 * have committed (NG-698 2nd review). The record is not known to be there or not; the sentence says so.
 */
export type NotKeptOutcome = AiCreditOutcome | 'already-saved' | 'unconfirmed';

/**
 * NG-698: refund the open reservation of an AI answer that is not kept, and say what happened to
 * its credit. `refund-pending` is answered when the refund cannot be verified; only a verified
 * refund is reported as `refunded`, so the screen never claims a refund it did not see.
 *
 * `already-saved` is answered when the reservation was already settled: the save transaction
 * committed, so the answer is NOT lost and must not be reported as "not saved". The caller answers
 * with the saved record (see the callers in M10, M6, M2 and M9).
 *
 * `writesCompleted` is true only when the save's transaction ran its last write (the settle) before it
 * failed. A failed save with unfinished writes did not commit, so an unverifiable refund stays
 * `refund-pending`. With every write done, an unverifiable refund may hide a commit whose
 * acknowledgement was lost, so the answer is `unconfirmed` and never "not saved".
 */
export async function refundNotKeptAnswer(
  call: RefundableCall,
  openReservation: string | undefined,
  writesCompleted = false,
): Promise<NotKeptOutcome> {
  if (!openReservation) return 'not-charged';
  const outcome = await refundUndeliveredCallOutcome(call, openReservation);
  if (outcome === 'already-settled') return 'already-saved';
  if (outcome === 'refunded') return 'refunded';
  return writesCompleted ? 'unconfirmed' : 'refund-pending';
}

/**
 * The refusal for an answer that was not kept. `already-saved` and `unconfirmed` both mean the save
 * may have committed, so the refusal is the unconfirmed one, never "not saved".
 */
export function notKeptRefusal(outcome: NotKeptOutcome, detail: string): Error {
  if (outcome === 'already-saved' || outcome === 'unconfirmed') return new AiOutputSaveUnconfirmedError(detail);
  return new AiOutputNotSavedError(outcome, detail);
}
