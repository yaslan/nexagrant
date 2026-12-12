import { takeRateLimit, type RateLimitClient } from '@/lib/rate-limit-window';

/**
 * NG-543 — the limit of the lift POST (src/app/api/email/resubscribe/route.ts): 20 a minute per
 * resubscribe token, counted in the database so every app process shares it (was process-local
 * `ReportLimiter`, NG-502 review crw5 D-4).
 *
 * Per token (the address HMAC it carries): one recipient's replays cannot spend another's budget.
 * The route spends it only after the signature, the body cap and the form have passed, so a
 * forged or malformed request costs nothing here.
 */
export const RESUBSCRIBE_LIFTS_PER_WINDOW = 20;
export const RESUBSCRIBE_LIFT_WINDOW_MS = 60_000;

/** The bucket name of one token; hashed again before it is stored (rateLimitBucket). */
export function resubscribeLiftBucket(addressHash: string): string {
  return `resubscribe:${addressHash}`;
}

/** True when this lift may go on; false when the token's window is spent. */
export function takeResubscribeLift(addressHash: string, client?: RateLimitClient): Promise<boolean> {
  return takeRateLimit(resubscribeLiftBucket(addressHash), RESUBSCRIBE_LIFTS_PER_WINDOW, RESUBSCRIBE_LIFT_WINDOW_MS, client);
}
