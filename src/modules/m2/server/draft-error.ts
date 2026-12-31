import { NG_PLAN_LIMIT_REACHED } from '@/lib/billing/nexagrant/codes';
import { AI_OUTPUT_SAVE_UNCONFIRMED_DIGEST } from '@/lib/ai-refund-note';
import { LLM_REFUSED_DIGEST, LLM_TRUNCATED_DIGEST } from '@/lib/llm-outcome';
import { PILOT_EXPIRED_DIGEST } from '@/lib/pilot-expired';
import type { ConceptDraftFailure } from '../types';

/**
 * Where in `generateConceptNoteDraft` an error came from. `retrieval` is the
 * background-context search (embedding + pgvector), `generation` the model call,
 * `setup` everything before them (template checks) and the final save.
 */
export type DraftStage = 'setup' | 'retrieval' | 'generation';

// The messages src/lib/llm.ts throws today (`requireApiKey`, `embedText`,
// `reserveCallCredits`). Matched by text because llm.ts throws plain `Error`s
// and other call sites match the same text (call-detail-api.ts,
// musteri-hatti/ai-actions.ts). draft-error.test.ts pins both.
const KEY_MISSING = /\b(?:ANTHROPIC|OPENAI)_API_KEY not set\b/;
const NO_CREDITS = /Insufficient AI credits/;

function digestOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { digest } = error as { digest?: unknown };
  return typeof digest === 'string' ? digest : undefined;
}

/**
 * NG-456: the code the editor shows for a failed draft.
 *
 * Every value returned here is a literal or a constant, never a piece of the
 * caught error: its message can hold a provider response body or a database
 * host, and it is logged on the server instead (the action-return guard in
 * tests/api/api-error-body-guard.test.ts holds this file to that). A refusal
 * digest the browser is meant to read (src/lib/hooks/use-action-error-text.ts)
 * is passed on as its own constant, and only the four a draft can meet
 * (the three refusals and the NG-698 save-unconfirmed one); any other digest is dropped.
 *
 * An invalid template section is not here: the action answers it from the
 * template before the first call (`firstInvalidSectionKey`).
 */
export function classifyDraftError(error: unknown, stage: DraftStage): ConceptDraftFailure {
  const message = error instanceof Error ? error.message : '';
  if (KEY_MISSING.test(message)) return { ok: false, code: 'AI_NOT_CONFIGURED' };
  if (NO_CREDITS.test(message)) return { ok: false, code: 'INSUFFICIENT_CREDITS' };

  const digest = digestOf(error);
  if (digest === NG_PLAN_LIMIT_REACHED) return { ok: false, code: 'PLAN_LIMIT' };
  // NG-698 2nd review: the save may have committed; the editor shows the unconfirmed sentence for it.
  if (digest === AI_OUTPUT_SAVE_UNCONFIRMED_DIGEST) return { ok: false, code: 'UNKNOWN', digest: AI_OUTPUT_SAVE_UNCONFIRMED_DIGEST };
  if (stage === 'retrieval') return { ok: false, code: 'RETRIEVAL_FAILED' };
  if (digest === LLM_TRUNCATED_DIGEST) return { ok: false, code: 'UNKNOWN', digest: LLM_TRUNCATED_DIGEST };
  if (digest === LLM_REFUSED_DIGEST) return { ok: false, code: 'UNKNOWN', digest: LLM_REFUSED_DIGEST };
  if (digest === PILOT_EXPIRED_DIGEST) return { ok: false, code: 'UNKNOWN', digest: PILOT_EXPIRED_DIGEST };
  return { ok: false, code: 'UNKNOWN' };
}
