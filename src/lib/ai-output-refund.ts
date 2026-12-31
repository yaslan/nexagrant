import { refundUndeliveredCallOutcome } from '@/lib/llm';
import {
  AiOutputNotSavedError,
  AiOutputSaveUnconfirmedError,
  type AiCreditOutcome,
} from '@/lib/ai-refund-note';

type RefundableCall = Parameters<typeof refundUndeliveredCallOutcome>[0];

/** `already-saved`: the save committed, so the credit stands and the record exists (NG-698 review B-1). */
export type NotKeptOutcome = AiCreditOutcome | 'already-saved';

/**
 * NG-698: refund the open reservation of an AI answer that is not kept, and say what happened to
 * its credit. `refund-pending` is answered when the refund cannot be verified; only a verified
 * refund is reported as `refunded`, so the screen never claims a refund it did not see.
 *
 * `already-saved` is answered when the reservation was already settled: the save transaction
 * committed, so the answer is NOT lost and must not be reported as "not saved". The caller answers
 * with the saved record (see the callers in M10, M6, M2 and M9).
 */
export async function refundNotKeptAnswer(
  call: RefundableCall,
  openReservation: string | undefined,
): Promise<NotKeptOutcome> {
  if (!openReservation) return 'not-charged';
  const outcome = await refundUndeliveredCallOutcome(call, openReservation);
  if (outcome === 'already-settled') return 'already-saved';
  return outcome === 'refunded' ? 'refunded' : 'refund-pending';
}

/**
 * The refusal for an answer that was not kept. An `already-saved` outcome reaching here means the
 * caller could not read its saved record back, so the refusal is the unconfirmed one, never "not saved".
 */
export function notKeptRefusal(outcome: NotKeptOutcome, detail: string): Error {
  if (outcome === 'already-saved') return new AiOutputSaveUnconfirmedError(detail);
  return new AiOutputNotSavedError(outcome, detail);
}
