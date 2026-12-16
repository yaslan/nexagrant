import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '@/lib/db';

/**
 * NG-543 — a fixed-window request limit that every app process shares.
 *
 * `ReportLimiter` (src/lib/csp-report.ts) counts in process memory: N instances allow N times the
 * limit, and a restart resets it. This one counts in the `RateLimitWindow` table, so every process
 * adds to the same number and a restart forgets nothing.
 *
 * One atomic upsert per request: the row of the bucket is locked by `ON CONFLICT`, so two processes
 * asking at the same moment are serialised and cannot both take the last slot. The window is read
 * on the DATABASE clock (`clock_timestamp()` in UTC), not on the caller's, so instances with skewed
 * clocks or another session TimeZone still agree on when a window ends.
 *
 * A fixed window, like the API-key limit (src/lib/api-auth.ts): a caller can spend at most twice the
 * limit across one window boundary. The count stops at `limit + 1`, so a flood cannot overflow it.
 *
 * The row holds a SHA-256 of the bucket name, never the name: the table has no RLS (no tenant, see
 * prisma/migrations/add-rate-limit-window.sql), so it must not hold anything that names a person or an
 * address in clear. A hash of a keyed address digest is still pseudonymous, though, so rows are kept
 * 1 day only (purgeExpiredRateLimitWindows below, NG-556). A database failure is thrown, never
 * answered: the limit is not skipped (fail closed).
 */

export type RateLimitClient = Pick<PrismaClient, '$queryRaw'>;

/** The stored key of a bucket name. Pure. */
export function rateLimitBucket(name: string): string {
  return createHash('sha256').update(name, 'utf8').digest('hex');
}

/**
 * NG-556 Ö-1/Ö-4 — the longest window a caller may ask for: 1 day. Rows older than this are deleted
 * nightly (`rate_limit_window_purge()`, prisma/migrations/add-rate-limit-window-purge.sql), so a
 * longer window would be reset by the purge. It also keeps `${windowMs}::int` far below the int4
 * ceiling (2_147_483_647 ms): a larger value would make every take throw (fail closed → a route
 * answering 500 for good).
 */
export const RATE_LIMIT_MAX_WINDOW_MS = 86_400_000;

/** How long a row is kept after its window started (the purge's cutoff). Same day as above. */
export const RATE_LIMIT_WINDOW_RETENTION_DAYS = 1;

function assertIntegerInRange(name: string, value: number, max: number): void {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError(`takeRateLimit ${name} must be an integer in 1..${max}, got ${String(value)}`);
  }
}

/**
 * Counts one request against `name` and answers whether it may go on: true while this window has
 * seen at most `limit` requests (this one included), false after. A refused request still counts.
 */
export async function takeRateLimit(
  name: string,
  limit: number,
  windowMs: number,
  client: RateLimitClient = prisma
): Promise<boolean> {
  assertIntegerInRange('limit', limit, 2_147_483_646);
  assertIntegerInRange('windowMs', windowMs, RATE_LIMIT_MAX_WINDOW_MS);
  const bucket = rateLimitBucket(name);
  const rows = await client.$queryRaw<{ count: number }[]>`
    INSERT INTO "RateLimitWindow" ("bucket", "windowStartedAt", "count")
    VALUES (${bucket}, (clock_timestamp() AT TIME ZONE 'UTC'), 1)
    ON CONFLICT ("bucket") DO UPDATE SET
      "count" = CASE
        WHEN "RateLimitWindow"."windowStartedAt" <= EXCLUDED."windowStartedAt" - ${windowMs}::int * interval '1 millisecond'
        THEN 1
        ELSE LEAST("RateLimitWindow"."count" + 1, ${limit}::int + 1) END,
      "windowStartedAt" = CASE
        WHEN "RateLimitWindow"."windowStartedAt" <= EXCLUDED."windowStartedAt" - ${windowMs}::int * interval '1 millisecond'
        THEN EXCLUDED."windowStartedAt"
        ELSE "RateLimitWindow"."windowStartedAt" END
    RETURNING "count"`;
  const count = rows[0]?.count;
  if (typeof count !== 'number') throw new Error('takeRateLimit: the upsert returned no count');
  return count <= limit;
}

/**
 * NG-556 Ö-1 — deletes every window that started more than RATE_LIMIT_WINDOW_RETENTION_DAYS ago and
 * returns how many went. A lift bucket is built from the address HMAC, so a row is pseudonymous
 * data: whoever holds EMAIL_OPTOUT_SECRET can find an address's last lift time in it. Kept 1 day.
 *
 * The delete is the owner-run function `rate_limit_window_purge()` (SECURITY DEFINER): fabrika_app
 * still holds no DELETE on the table. It takes no argument; the cutoff is the database clock minus
 * 1 day, so no caller clock can reach a live window. Run nightly by the rate-limit-window-cleanup job.
 */
export async function purgeExpiredRateLimitWindows(client: RateLimitClient = prisma): Promise<{ deletedCount: number }> {
  const rows = await client.$queryRaw<{ removed: number }[]>`SELECT rate_limit_window_purge()::int AS removed`;
  const row = rows[0];
  if (!row) throw new Error('rate_limit_window_purge returned no row');
  return { deletedCount: row.removed };
}
