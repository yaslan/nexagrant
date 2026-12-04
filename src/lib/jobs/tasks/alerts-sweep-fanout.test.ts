import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * NG-419 K4 — the daily alerts-sweep checks the call-change fan-out heartbeat on every run. The
 * sync's own check (carryCallChanges) runs only when the sync runs, so a sync that never runs would
 * otherwise never raise the stale alert. This pins the wiring: the sweep task calls the check, with
 * the default heartbeat, after the orphan sweep. The live half is in
 * tests/call-changes-stale.live.test.ts ("no sync runs at all").
 *
 * NG-423 — the check runs in `finally` (runAlertsSweep): a sweep that throws still gets its check,
 * and the sweep's own error is what the job reports.
 */
vi.mock('@/lib/db', () => ({
  prisma: {
    systemAlert: {
      findMany: vi.fn(async () => []),
      update: vi.fn(async () => ({})),
      create: vi.fn(async () => ({ id: 'x' })),
    },
    tenant: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock('@/lib/calls/call-changes', () => ({
  alertIfFanoutStale: vi.fn(async () => undefined),
  systemAlertHeartbeat: vi.fn(() => ({ key: 'call-change-fanout-default' })),
  // known-since.ts reads this default at call time; the mock must export it or the body throws before the check.
  FANOUT_SCHEDULED_JOB_ID: 'k1-daily-calls',
}));

import { alertsSweepTask, runAlertsSweep } from './alerts-sweep';
import { alertIfFanoutStale, systemAlertHeartbeat } from '@/lib/calls/call-changes';

/** The worker connection the task gets from graphile-worker: `withPgClient` runs the callback on it. */
const workerQuery = vi.fn(async (_sql: string, _params?: unknown[]) => ({
  rows: [{ known_since: new Date('2026-12-01T00:00:00.000Z') }],
}));
const helpers = {
  job: { id: 'alerts-sweep', attempts: 1, max_attempts: 1 },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  withPgClient: vi.fn(async (fn: (c: { query: typeof workerQuery }) => Promise<unknown>) => fn({ query: workerQuery })),
} as unknown as Parameters<typeof alertsSweepTask>[1];

const OK_OUT = { success: true, scanned: 0, closed: 0 } as const;

describe('NG-419 K4: the alerts-sweep also checks the call-change fan-out heartbeat', () => {
  beforeEach(() => {
    vi.mocked(alertIfFanoutStale).mockClear();
    vi.mocked(systemAlertHeartbeat).mockClear();
    workerQuery.mockClear();
  });

  it('runs the stale check on every sweep, with the default heartbeat and seenBy alerts-sweep', async () => {
    await alertsSweepTask({}, helpers);
    expect(vi.mocked(systemAlertHeartbeat)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(alertIfFanoutStale)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(alertIfFanoutStale).mock.calls[0]?.[0]).toEqual({ key: 'call-change-fanout-default' });
    expect(vi.mocked(alertIfFanoutStale).mock.calls[0]?.[2]).toBe('alerts-sweep');
  });

  it('NG-423: the stale check reads known_since on the worker connection (never Prisma)', async () => {
    await alertsSweepTask({}, helpers);
    const reader = vi.mocked(alertIfFanoutStale).mock.calls[0]?.[3];
    expect(typeof reader).toBe('function');
    const since = await reader?.();
    expect(since).toEqual(new Date('2026-12-01T00:00:00.000Z'));
    expect(workerQuery).toHaveBeenCalledTimes(1);
    expect(String(workerQuery.mock.calls[0]?.[0])).toContain('graphile_worker._private_known_crontabs');
  });
});

describe('NG-423: the stale check runs even when the sweep throws', () => {
  it('a sweep that throws still runs the check, and the sweep error still reaches the job', async () => {
    const check = vi.fn(async () => undefined);
    await expect(
      runAlertsSweep(async () => {
        throw new Error('sweep down');
      }, check)
    ).rejects.toThrow('sweep down');
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('a failing check after a throwing sweep does not replace the sweep error', async () => {
    const check = vi.fn(async () => {
      throw new Error('stale write failed');
    });
    await expect(
      runAlertsSweep(async () => {
        throw new Error('sweep down');
      }, check)
    ).rejects.toThrow('sweep down');
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('a successful sweep returns its output and the check runs once', async () => {
    const check = vi.fn(async () => undefined);
    await expect(runAlertsSweep(async () => OK_OUT, check)).resolves.toEqual(OK_OUT);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('a failing check after a successful sweep is logged, the sweep result still returns', async () => {
    const check = vi.fn(async () => {
      throw new Error('stale write failed');
    });
    await expect(runAlertsSweep(async () => OK_OUT, check)).resolves.toEqual(OK_OUT);
  });
});
