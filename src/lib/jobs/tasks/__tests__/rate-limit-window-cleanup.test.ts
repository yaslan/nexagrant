import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobHelpers } from 'graphile-worker';

// The purge itself is pinned against Postgres in tests/rate-limit-window-purge.live.test.ts;
// here only the job around it: nothing from the payload reaches the purge, and a failure alerts.
const alerts: Array<Record<string, unknown>> = [];
vi.mock('@/lib/observability/system-alert', () => ({
  recordAlert: vi.fn(async (a: Record<string, unknown>) => {
    alerts.push(a);
  }),
}));
const purgeExpiredRateLimitWindows = vi.fn();
vi.mock('@/lib/rate-limit-window', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit-window')>()),
  purgeExpiredRateLimitWindows,
}));

const { rateLimitWindowCleanupTask } = await import('../rate-limit-window-cleanup');

function helpersFor(attempts = 1, maxAttempts = 5): JobHelpers {
  const noop = () => {};
  return {
    job: { id: '9', attempts, max_attempts: maxAttempts } as unknown as JobHelpers['job'],
    logger: { info: noop, warn: noop, error: noop, debug: noop } as unknown as JobHelpers['logger'],
  } as unknown as JobHelpers;
}

beforeEach(() => {
  alerts.length = 0;
  purgeExpiredRateLimitWindows.mockReset();
});

describe('rate-limit-window-cleanup job (NG-556 Ö-1)', () => {
  it('runs the purge with nothing from the payload', async () => {
    purgeExpiredRateLimitWindows.mockResolvedValue({ deletedCount: 7 });
    await rateLimitWindowCleanupTask({ _cron: { ts: '2099-01-01T03:10:00.000Z' }, cutoff: '2099-01-01' }, helpersFor());
    expect(purgeExpiredRateLimitWindows).toHaveBeenCalledTimes(1);
    expect(purgeExpiredRateLimitWindows.mock.calls[0]).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it('a failure writes an error SystemAlert at once and rethrows so the queue retries', async () => {
    purgeExpiredRateLimitWindows.mockRejectedValue(new Error('function rate_limit_window_purge() does not exist'));
    await expect(rateLimitWindowCleanupTask({}, helpersFor(1))).rejects.toThrow('does not exist');
    expect(alerts).toEqual([
      {
        level: 'error',
        source: 'rate-limit-window-cleanup',
        message: 'RateLimitWindow cleanup failed: function rate_limit_window_purge() does not exist',
        meta: { retentionDays: 1 },
      },
    ]);
  });
});
