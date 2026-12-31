'use client';

import { useCallback } from 'react';
import { useTranslations } from 'next-intl';
import { isPilotExpired } from '@/lib/pilot-expired';
import { isForbiddenRole } from '@/lib/forbidden-role';
import { isServiceBusy } from '@/lib/service-busy';
import { isModuleUnavailable } from '@/lib/module-unavailable';
import { isSessionRequired } from '@/lib/session-required';
import { isLlmRefused, isLlmTruncated } from '@/lib/llm-outcome';
import { aiOutputNotSavedOutcome, isAiOutputSaveUnconfirmed } from '@/lib/ai-refund-note';

/**
 * The text to show for a failed server action.
 *
 * `error` is whatever the call site already has: the value it caught from a
 * rejected action, or the error code a value-returning action answered. A pilot
 * refusal (src/lib/pilot-expired.ts) gets the one "pilot ended, editing is off"
 * sentence; anything else gets `fallback` — the call site's own message,
 * unchanged. So a site keeps its wording and only stops telling an expired
 * pilot to "try again" (TASK-MUMIIUEGJ6N8B). An AI answer cut off at the
 * length limit or declined by the model gets its own sentence the same way
 * (TASK-MUN4PSBP19RKK), and so does a write the caller's role may not make
 * (src/lib/forbidden-role.ts, TASK-MUN80UOUPB2A4), and a write refused because
 * the database had no connection to give (src/lib/service-busy.ts,
 * TASK-MUOF85BU7BV3X), and an action the module gate refused
 * (src/lib/module-unavailable.ts, TASK-MUUS5HE3OW0CT), and an action called
 * without a signed-in session (src/lib/session-required.ts,
 * TASK-MV15MNI79MSWO) — or with a session that has no tenant, which is the
 * same refusal, so that one sentence covers both and also points to the
 * workspace administrator (TASK-MVNI0HJ9PMZ62). Pass a function when the fallback is looked up from
 * the code itself (`() => t(`errors.${code}`)`), so the lookup never runs for
 * `'pilotExpired'`, which that namespace does not have.
 * A site that showed nothing for a thrown error passes `null`: it still shows
 * nothing for other errors, and the pilot sentence for this one.
 */
export function useActionErrorText(): <F extends string | null>(error: unknown, fallback: F | (() => F)) => string | F {
  const t = useTranslations('Common');
  return useCallback(
    <F extends string | null>(error: unknown, fallback: F | (() => F)): string | F => {
      if (isPilotExpired(error)) return t('pilotExpired');
      if (isForbiddenRole(error)) return t('forbiddenRole');
      if (isServiceBusy(error)) return t('serviceBusy');
      if (isSessionRequired(error)) return t('sessionExpired');
      if (isModuleUnavailable(error)) return t('moduleUnavailable');
      if (isLlmTruncated(error)) return t('aiTruncated');
      if (isLlmRefused(error)) return t('aiRefused');
      // NG-698: an AI text that was not kept; the credit sentence claims a refund only when it was verified.
      const notSaved = aiOutputNotSavedOutcome(error);
      if (notSaved === 'refunded') return t('aiOutputNotSavedRefunded');
      if (notSaved === 'not-charged') return t('aiOutputNotSavedNotCharged');
      if (notSaved === 'refund-pending') return t('aiOutputNotSavedRefundPending');
      // NG-698 review B-1: the save may have happened; the sentence must not say "not saved".
      if (isAiOutputSaveUnconfirmed(error)) return t('aiOutputSaveUnconfirmed');
      return typeof fallback === 'function' ? fallback() : fallback;
    },
    [t]
  );
}
