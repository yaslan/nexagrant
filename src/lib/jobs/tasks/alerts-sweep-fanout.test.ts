import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * NG-419 K4 — the daily alerts-sweep checks the call-change fan-out heartbeat on every run. The
 * sync's own check (carryCallChanges) runs only when the sync runs, so a sync that never runs would
 * otherwise never raise the stale alert. This pins the wiring: the sweep task calls the check, with
 * the default heartbeat, after the orphan sweep. The live half is in
 * tests/call-changes-stale.live.test.ts ("no sync runs at all").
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
}));

import { alertsSweepTask } from './alerts-sweep';
import { alertIfFanoutStale, systemAlertHeartbeat } from '@/lib/calls/call-changes';

const helpers = {
  job: { id: 'alerts-sweep', attempts: 1, max_attempts: 1 },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
} as unknown as Parameters<typeof alertsSweepTask>[1];

describe('NG-419 K4: the alerts-sweep also checks the call-change fan-out heartbeat', () => {
  beforeEach(() => {
    vi.mocked(alertIfFanoutStale).mockClear();
    vi.mocked(systemAlertHeartbeat).mockClear();
  });

  it('runs the stale check on every sweep, with the default heartbeat and seenBy alerts-sweep', async () => {
    await alertsSweepTask({}, helpers);
    expect(vi.mocked(systemAlertHeartbeat)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(alertIfFanoutStale)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(alertIfFanoutStale).mock.calls[0]?.[0]).toEqual({ key: 'call-change-fanout-default' });
    expect(vi.mocked(alertIfFanoutStale).mock.calls[0]?.[2]).toBe('alerts-sweep');
  });
});
