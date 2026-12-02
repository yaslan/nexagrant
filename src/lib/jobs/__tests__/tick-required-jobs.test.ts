import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobHelpers } from 'graphile-worker';

// Job bodies must never run on a bad tick: each body touches the DB or the Python worker.
// These mocks make an accidental body run observable instead of hitting real services.
const alerts: Array<Record<string, unknown>> = [];
vi.mock('@/lib/observability/system-alert', () => ({
  recordAlert: vi.fn(async (a: Record<string, unknown>) => {
    alerts.push(a);
  }),
}));
const bodyGuard = vi.hoisted(() => ({ calls: 0 }));
vi.mock('@/lib/db', () => ({
  prisma: new Proxy({}, { get: () => { bodyGuard.calls += 1; throw new Error('body touched prisma'); } }),
  withTenant: () => {
    bodyGuard.calls += 1;
    throw new Error('body touched withTenant');
  },
}));

const { agencyMonthlyReportTask } = await import('../tasks/agency-monthly-report');
const { creditsMonthlyGrantTask } = await import('../tasks/credits-monthly-grant');
const { k2MonthlyCordisTask } = await import('../tasks/k2-monthly-cordis');

function helpersFor(attempts = 1, maxAttempts = 5): JobHelpers {
  const noop = () => {};
  return {
    job: { id: '11', attempts, max_attempts: maxAttempts } as unknown as JobHelpers['job'],
    logger: { info: noop, warn: noop, error: noop, debug: noop } as unknown as JobHelpers['logger'],
  } as unknown as JobHelpers;
}

const TASKS = [
  ['agency-monthly-report', agencyMonthlyReportTask],
  ['credits-monthly-grant', creditsMonthlyGrantTask],
  ['k2-monthly-cordis', k2MonthlyCordisTask],
] as const;

beforeEach(() => {
  alerts.length = 0;
  bodyGuard.calls = 0;
});

describe('tick-dependent monthly jobs with an unreadable cron tick (NG-389)', () => {
  // The guard is what stops the body here. The mocks above throw on any DB touch, so a
  // missing guard shows as a rejected run (not a resolved one) plus bodyGuard.calls > 0.
  it.each(TASKS)('%s ends without a throw (not retried), never touches the body, writes the bad-tick alert', async (id, task) => {
    await expect(task({ _cron: { ts: 'garbage' } }, helpersFor(1, 5))).resolves.toBeUndefined();
    expect(bodyGuard.calls).toBe(0);
    expect(alerts).toEqual([
      expect.objectContaining({
        level: 'error',
        dedupeKey: `job-queue:${id}:bad-tick`,
        message: expect.stringContaining('is not retried'),
      }),
    ]);
  });

  it.each(TASKS)('%s with an empty tick on the last attempt: no throw, no exhausted alert, body untouched', async (id, task) => {
    await expect(task({ _cron: { ts: '' } }, helpersFor(5, 5))).resolves.toBeUndefined();
    expect(bodyGuard.calls).toBe(0);
    expect(alerts.map((a) => a.dedupeKey)).toEqual([`job-queue:${id}:bad-tick`]);
  });
});
