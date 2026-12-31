import { refundUndeliveredCall } from '@/lib/llm';
import type { AiCreditOutcome } from '@/lib/ai-refund-note';

type RefundableCall = Parameters<typeof refundUndeliveredCall>[0];

/**
 * NG-698: refund the open reservation of an AI answer that is not kept, and say what happened to
 * its credit. `refund-pending` is answered when the refund cannot be verified; only a verified
 * refund is reported as `refunded`, so the screen never claims a refund it did not see.
 */
export async function refundNotKeptAnswer(
  call: RefundableCall,
  openReservation: string | undefined,
): Promise<AiCreditOutcome> {
  if (!openReservation) return 'not-charged';
  return (await refundUndeliveredCall(call, openReservation)) ? 'refunded' : 'refund-pending';
}
