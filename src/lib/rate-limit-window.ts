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
 * address. A database failure is thrown, never answered: the limit is not skipped (fail closed).
 */

export type RateLimitClient = Pick<PrismaClient, '$queryRaw'>;

/** The stored key of a bucket name. Pure. */
export function rateLimitBucket(name: string): string {
  return createHash('sha256').update(name, 'utf8').digest('hex');
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`takeRateLimit ${name} must be an integer >= 1, got ${String(value)}`);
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
  assertPositiveInteger('limit', limit);
  assertPositiveInteger('windowMs', windowMs);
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
