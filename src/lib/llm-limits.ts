/**
 * NG-510 — the time and retry limits of one provider call. Pure constants and one function, no imports, so
 * the reservation reconciler can derive its own bounds from the same numbers without loading llm.ts.
 *
 * llm.ts is the only adapter that applies them (CLAUDE.md rule 5); nothing else sets a call deadline.
 */

/** Retries after the first failed attempt of one provider call (withRetry in llm.ts). */
export const LLM_MAX_RETRIES = 3;

/** Backoff before retry n is LLM_RETRY_BASE_MS * 2^(n-1): 1 s, 2 s, 4 s. */
export const LLM_RETRY_BASE_MS = 1000;

/**
 * The wall-clock limit of ONE generateCompletion call, counted from its start (the reservation included).
 * It covers every attempt, every backoff and reading the response body: one AbortSignal, shared by all of
 * them, so a provider that trickles its answer is cut here. The per-socket undici timeouts (connect, headers,
 * body idle) are NOT the limit: a body idle timeout restarts with each byte, so a slow stream never trips it.
 * A reserved call is therefore in flight for at most this plus LLM_RETRY_OVERSHOOT_MS.
 */
export const LLM_CALL_TOTAL_MS = 10 * 60_000;

/**
 * The longest a retry can begin after LLM_CALL_TOTAL_MS: a backoff sleep is not abortable, so a retry started
 * just before the limit can wake up to the sum of the backoffs late, then fails at once on the aborted signal.
 */
export const LLM_RETRY_OVERSHOOT_MS = LLM_RETRY_BASE_MS * (2 ** LLM_MAX_RETRIES - 1);

/**
 * The longest a settle or refund transaction waits for the tenant credit lock (NG-510 Ö-1). Set on the
 * transaction by lockTenantCredits (`set_config('lock_timeout', …, true)` before the advisory lock), so the wait is bounded.
 * Below RECONCILE_TAIL_MS (5 min), which is the tail the reconciler's MIN_IN_FLIGHT_MINUTES leaves for these writes.
 */
export const SETTLE_LOCK_WAIT_MS = 4 * 60_000;

/**
 * The absolute deadline (epoch ms) of one call: the caller's own `deadlineAt` (M17 passes its run deadline)
 * or the total limit, whichever comes first. A caller can shorten the limit, never lengthen it.
 */
export function callDeadlineAt(deadlineAt: number | undefined, startedAt: number): number {
  const limit = startedAt + LLM_CALL_TOTAL_MS;
  return deadlineAt === undefined ? limit : Math.min(deadlineAt, limit);
}
