import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-556 Ö-1 — RateLimitWindow retention against the real database, over `fabrika_app`
 * (NOBYPASSRLS, asserted). fabrika_app holds no DELETE on the table, so the purge runs through the
 * owner-run function rate_limit_window_purge(). This proves: a row whose window started more than
 * 1 day ago goes, a fresh row (written by takeRateLimit) and a row just inside the day stay
 * (boundary 23 h / 25 h), a second run removes none of ours, the function takes no cutoff from the
 * caller, and fabrika_app still cannot DELETE directly.
 */

const SUITE = 'rate-limit-window-purge.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `rlp-${Date.now().toString(36)}`;

const { createDbClient } = await import('@/lib/db');
const { purgeExpiredRateLimitWindows, rateLimitBucket, takeRateLimit } = await import('@/lib/rate-limit-window');

let rls: PrismaClient | undefined;
let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const buckets: string[] = [];

function bucket(label: string): string {
  const b = rateLimitBucket(`${RUN}:${label}`);
  buckets.push(b);
  return b;
}

/** A row written by the owner with its window started `hours` ago on the database clock (UTC). */
async function aged(label: string, hours: number): Promise<string> {
  const b = bucket(label);
  await admin!.$executeRaw`
    INSERT INTO "RateLimitWindow" ("bucket", "windowStartedAt", "count")
    VALUES (${b}, (clock_timestamp() AT TIME ZONE 'UTC') - ${hours}::int * interval '1 hour', 3)`;
  return b;
}

async function present(ids: string[]): Promise<string[]> {
  const rows = await admin!.rateLimitWindow.findMany({ where: { bucket: { in: ids } }, select: { bucket: true } });
  return rows.map((r) => r.bucket).sort();
}

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:rls-role`.';
    return;
  }
  rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  try {
    await rls.$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await assertRlsSubjectRole(rls, SUITE);
  ready = true;
});

beforeEach((ctx) => {
  if (!ready) ctx.skip(skipReason);
});

afterAll(async () => {
  if (admin && buckets.length > 0) {
    await admin.rateLimitWindow.deleteMany({ where: { bucket: { in: presentIds(buckets) } } });
  }
  await rls?.$disconnect();
  await admin?.$disconnect();
});

describe('NG-556 Ö-1: RateLimitWindow rows older than 1 day are purged', () => {
  test('the old row goes, the fresh row and the row inside the day stay; a second run removes none of ours', async () => {
    const old = await aged('old', 48);
    const edgeOut = await aged('edge-out', 25);
    const edgeIn = await aged('edge-in', 23);
    const freshName = `${RUN}:fresh`;
    buckets.push(rateLimitBucket(freshName));
    expect(await takeRateLimit(freshName, 5, 60_000, rls!)).toBe(true);
    const fresh = rateLimitBucket(freshName);

    const all = [old, edgeOut, edgeIn, fresh];
    expect(await present(all)).toEqual([...all].sort());

    const first = await purgeExpiredRateLimitWindows(rls!);
    const remaining = await present(all);
    console.log(`[NG-556] purge #1 deleted=${first.deletedCount}; ours left: ${remaining.map((b) => (b === fresh ? 'fresh' : b === edgeIn ? 'edge-in(23h)' : b === edgeOut ? 'edge-out(25h)' : 'old(48h)')).join(', ')}`);
    expect(first.deletedCount).toBeGreaterThanOrEqual(2);
    expect(remaining).toEqual([fresh, edgeIn].sort());

    await purgeExpiredRateLimitWindows(rls!);
    expect(await present(all)).toEqual([fresh, edgeIn].sort());
    // The fresh window still counts where it was: the purge did not reset it.
    const row = await admin!.rateLimitWindow.findUnique({ where: { bucket: fresh }, select: { count: true } });
    expect(row?.count).toBe(1);
  });

  test('the function takes no argument; a caller-supplied cutoff is refused', async () => {
    const arity = await admin!.$queryRaw<{ n: number; definer: boolean }[]>`
      SELECT pronargs::int AS n, prosecdef AS definer FROM pg_proc WHERE proname = 'rate_limit_window_purge'`;
    expect(arity).toEqual([{ n: 0, definer: true }]);
    await expect(rls!.$queryRaw`SELECT rate_limit_window_purge(now())`).rejects.toThrow(/rate_limit_window_purge/);
  });

  test('fabrika_app still holds no DELETE on the table (only the function deletes)', async () => {
    const b = await aged('direct-delete', 48);
    await expect(rls!.$executeRaw`DELETE FROM "RateLimitWindow" WHERE "bucket" = ${b}`).rejects.toThrow(/permission denied/i);
    expect(await present([b])).toEqual([b]);
  });
});
