/**
 * NG-698: an AI text that was not kept, and what happened to its credit.
 *
 * Client-safe (no server imports): a thrown action's message is withheld in production, so the
 * browser reads the digest through `useActionErrorText` and shows the matching sentence in the
 * user's locale (`Common.aiOutputNotSaved*` in messages/*.json).
 *
 * - `refunded`: the refund was verified, so the sentence may say the credit was refunded.
 * - `not-charged`: no credit was reserved for this answer, so nothing was debited.
 * - `refund-pending`: the refund could not be verified. The sentence makes no refund claim; the
 *   reconciler is left to settle it (llm.ts has already raised an alert for the failed refund).
 */
export type AiCreditOutcome = 'refunded' | 'not-charged' | 'refund-pending';

const DIGESTS: Record<AiCreditOutcome, string> = {
  refunded: 'AI_OUTPUT_NOT_SAVED_REFUNDED',
  'not-charged': 'AI_OUTPUT_NOT_SAVED_NOT_CHARGED',
  'refund-pending': 'AI_OUTPUT_NOT_SAVED_REFUND_PENDING',
};

export class AiOutputNotSavedError extends Error {
  readonly digest: string;
  readonly outcome: AiCreditOutcome;

  constructor(outcome: AiCreditOutcome, detail: string) {
    super(`AI output was not saved (${detail}); credit: ${outcome}.`);
    this.name = 'AiOutputNotSavedError';
    this.outcome = outcome;
    this.digest = DIGESTS[outcome];
  }
}

/** The outcome a browser-side error carries as its digest, or null for any other error. */
export function aiOutputNotSavedOutcome(error: unknown): AiCreditOutcome | null {
  if (typeof error !== 'object' || error === null) return null;
  const { digest } = error as { digest?: unknown };
  const entry = (Object.keys(DIGESTS) as AiCreditOutcome[]).find((outcome) => DIGESTS[outcome] === digest);
  return entry ?? null;
}

/** Digest of {@link AiOutputSaveUnconfirmedError}; the browser maps it to `Common.aiOutputSaveUnconfirmed`. */
export const AI_OUTPUT_SAVE_UNCONFIRMED_DIGEST = 'AI_OUTPUT_SAVE_UNCONFIRMED';

/**
 * NG-698 review B-1: the save COMMITTED (its settle row exists), but the record could not be read back
 * to answer with. The text may therefore be saved; the sentence must not say it was not saved, and it
 * makes no refund claim, because the credit stands. The caller is told not to start the action again.
 */
export class AiOutputSaveUnconfirmedError extends Error {
  readonly digest: string = AI_OUTPUT_SAVE_UNCONFIRMED_DIGEST;

  constructor(detail: string) {
    super(`AI output save could not be confirmed (${detail}); the credit may still be charged.`);
    this.name = 'AiOutputSaveUnconfirmedError';
  }
}

/** True for the save-unconfirmed refusal (by digest, since the browser never sees the class). */
export function isAiOutputSaveUnconfirmed(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { digest?: unknown }).digest === AI_OUTPUT_SAVE_UNCONFIRMED_DIGEST;
}
