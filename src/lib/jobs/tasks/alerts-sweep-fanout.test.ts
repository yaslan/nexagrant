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
  scheduledSinceFromWorker: vi.fn(async () => null),
  systemAlertHeartbeat: vi.fn(() => ({ key: 'call-change-fanout-default' })),
}));

import { alertsSweepTask, runAlertsSweep } from './alerts-sweep';
import { alertIfFanoutStale, scheduledSinceFromWorker, systemAlertHeartbeat } from '@/lib/calls/call-changes';

const helpers = {
  job: { id: 'alerts-sweep', attempts: 1, max_attempts: 1 },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
} as unknown as Parameters<typeof alertsSweepTask>[1];

const OK_OUT = { success: true, scanned: 0, closed: 0 } as const;

describe('NG-419 K4: the alerts-sweep also checks the call-change fan-out heartbeat', () => {
  beforeEach(() => {
    vi.mocked(alertIfFanoutStale).mockClear();
    vi.mocked(systemAlertHeartbeat).mockClear();
    vi.mocked(scheduledSinceFromWorker).mockClear();
  });

  it('runs the stale check on every sweep, with the default heartbeat and seenBy alerts-sweep', async () => {
    await alertsSweepTask({}, helpers);
    expect(vi.mocked(systemAlertHeartbeat)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(alertIfFanoutStale)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(alertIfFanoutStale).mock.calls[0]?.[0]).toEqual({ key: 'call-change-fanout-default' });
    expect(vi.mocked(alertIfFanoutStale).mock.calls[0]?.[2]).toBe('alerts-sweep');
  });

  it('NG-423: the stale check passes the worker known_since reader (a never-run fan-out needs it)', async () => {
    await alertsSweepTask({}, helpers);
    const reader = vi.mocked(alertIfFanoutStale).mock.calls[0]?.[3];
    expect(typeof reader).toBe('function');
    await reader?.();
    expect(vi.mocked(scheduledSinceFromWorker)).toHaveBeenCalledTimes(1);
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
