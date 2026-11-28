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
  it.each(TASKS)('%s rejects so the queue retries, and writes the bad-tick alert', async (id, task) => {
    await expect(task({ _cron: { ts: 'garbage' } }, helpersFor(1, 5))).rejects.toThrow(/needs its cron tick/);
    expect(bodyGuard.calls).toBe(0);
    expect(alerts).toEqual([
      expect.objectContaining({
        level: 'warn',
        dedupeKey: `job-queue:${id}:bad-tick`,
      }),
    ]);
  });

  it.each(TASKS)('%s writes the exhausted alert on the last attempt too', async (id, task) => {
    await expect(task({ _cron: { ts: '' } }, helpersFor(5, 5))).rejects.toThrow();
    expect(alerts.map((a) => a.dedupeKey)).toEqual([`job-queue:${id}:bad-tick`, `job-queue:${id}:exhausted`]);
  });
});
