import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  RATE_LIMIT_MAX_WINDOW_MS,
  RATE_LIMIT_WINDOW_RETENTION_DAYS,
  takeRateLimit,
  type RateLimitClient,
} from '@/lib/rate-limit-window';

/**
 * NG-556 Ö-4 — `windowMs` reaches SQL as `${windowMs}::int`; 2^31 ms or more made every take throw
 * "integer out of range", and the route, failing closed, answered 500 for good. The bound is now
 * 1 day (RATE_LIMIT_MAX_WINDOW_MS), which is also the purge's cutoff (Ö-1): no live window can be
 * older than the rows the nightly job deletes.
 */

function fakeClient(): { client: RateLimitClient; calls: () => number } {
  const queryRaw = vi.fn(async () => [{ count: 1 }]);
  return { client: { $queryRaw: queryRaw } as unknown as RateLimitClient, calls: () => queryRaw.mock.calls.length };
}

describe('NG-556 Ö-4: takeRateLimit bounds windowMs before any SQL', () => {
  it.each([86_400_001, 2_147_483_647, 2_147_483_648, Number.MAX_SAFE_INTEGER])('refuses windowMs=%d without a query', async (windowMs) => {
    const { client, calls } = fakeClient();
    await expect(takeRateLimit('b', 20, windowMs, client)).rejects.toThrow(RangeError);
    expect(calls()).toBe(0);
  });

  it.each([0, -1, 1.5, Number.NaN])('still refuses windowMs=%d', async (windowMs) => {
    const { client, calls } = fakeClient();
    await expect(takeRateLimit('b', 20, windowMs, client)).rejects.toThrow(RangeError);
    expect(calls()).toBe(0);
  });

  it('accepts the 1-day ceiling and the 60-second window of the lift POST', async () => {
    for (const windowMs of [RATE_LIMIT_MAX_WINDOW_MS, 60_000, 1]) {
      const { client, calls } = fakeClient();
      expect(await takeRateLimit('b', 20, windowMs, client)).toBe(true);
      expect(calls()).toBe(1);
    }
  });

  it('refuses a limit whose limit + 1 would overflow int4', async () => {
    const { client, calls } = fakeClient();
    await expect(takeRateLimit('b', 2_147_483_647, 60_000, client)).rejects.toThrow(RangeError);
    expect(calls()).toBe(0);
  });

  it('the window ceiling, the retention and the SQL purge cutoff are the same day', () => {
    expect(RATE_LIMIT_MAX_WINDOW_MS).toBe(RATE_LIMIT_WINDOW_RETENTION_DAYS * 86_400_000);
    const sql = readFileSync('prisma/migrations/add-rate-limit-window-purge.sql', 'utf8');
    expect(sql).toMatch(/- interval '1 day'\)::timestamp\(3\)/);
  });
});
