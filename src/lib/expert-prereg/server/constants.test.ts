import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ATTEMPT_RETENTION_MS, IP_WINDOW_MS } from './constants';

/**
 * NG-393 — the IP limit counts ExpertPreRegAttempt rows inside IP_WINDOW_MS. Two other places
 * decide how long those rows live, and both must keep every row the window reads:
 *   - register.ts deletes attempts older than ATTEMPT_RETENTION_MS before it counts;
 *   - prisma/rls.sql lets the intake delete attempts older than '24 hours' (NG-243, the one
 *     intake exception). A shorter SQL interval than the TS retention would let the intake purge
 *     rows the code still means to keep; a longer one would make the code's delete touch 0 rows.
 */
describe('NG-393 · attempt retention, IP window and rls.sql agree', () => {
  it('keeps every attempt the IP window counts', () => {
    expect(ATTEMPT_RETENTION_MS).toBeGreaterThanOrEqual(IP_WINDOW_MS);
  });

  it("rls.sql's intake delete interval on ExpertPreRegAttempt is ATTEMPT_RETENTION_MS", () => {
    const rlsSql = readFileSync(resolve(process.cwd(), 'prisma/rls.sql'), 'utf8');
    const start = rlsSql.indexOf('CREATE POLICY intake_no_delete ON public."ExpertPreRegAttempt"');
    expect(start, 'prisma/rls.sql: ExpertPreRegAttempt intake_no_delete not found').toBeGreaterThan(-1);
    const policy = rlsSql.slice(start, rlsSql.indexOf(';', start));
    const intervals = [...policy.matchAll(/interval '(\d+) (hours?|minutes?|days?)'/g)];
    expect(intervals, policy).toHaveLength(1);
    const [, amount, unit] = intervals[0]!;
    const ms = { hour: 3_600_000, minute: 60_000, day: 86_400_000 }[unit!.replace(/s$/, '') as 'hour' | 'minute' | 'day'];
    expect(Number(amount) * ms).toBe(ATTEMPT_RETENTION_MS);
  });
});
