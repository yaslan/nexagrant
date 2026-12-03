import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * NG-423 — a call-change fan-out that NEVER succeeded (no heartbeat row) is alerted once the job
 * has been scheduled for longer than CALL_CHANGE_STALE_HOURS. The expected-since instant is the
 * worker's `known_since` (injected here as `scheduledSince`). Without it, or below the limit, no
 * alert. The live half (real SystemAlert rows) is tests/call-changes-stale.live.test.ts.
 */

vi.mock('@/lib/db', () => ({ prisma: { tenant: { findMany: vi.fn() } }, withTenant: vi.fn() }));
vi.mock('@/lib/notifications/preferences', () => ({ dispatchNotification: vi.fn() }));
vi.mock('@/lib/observability/system-alert', () => ({
  recordAlert: vi.fn(async () => ({ status: 'recorded' })),
  resolveAlerts: vi.fn(async () => ({ resolved: 0 })),
  ALERT_DEDUPE_KEY_KEY: 'alertDedupeKey',
}));

import { recordAlert, resolveAlerts } from '@/lib/observability/system-alert';
import { alertIfFanoutStale, carryCallChanges, type FanoutHeartbeat, type PropagationResult, type TopicChangeEvent } from '@/lib/calls/call-changes';

const NOW = new Date('2026-12-03T12:00:00.000Z');
const HOUR = 3_600_000;
const EVENT: TopicChangeEvent = { topicId: 'topic-1', identifier: 'HORIZON-X', changeId: 'change-1', fields: ['deadlines'] };
const ok = (): PropagationResult => ({
  tenants: 1,
  tenantsFailed: 0,
  opportunitiesFlagged: 0,
  notificationsDispatched: 0,
  opportunitiesWithoutRecipient: 0,
  errors: [],
});

/** A heartbeat with no row yet; markOk moves `last` like the DB row would. */
function neverRunHeartbeat(): FanoutHeartbeat & { last: Date | null } {
  const hb = {
    key: 'hb-never',
    last: null as Date | null,
    lastOk: async () => hb.last,
    markOk: async (at: Date) => {
      hb.last = at;
    },
  };
  return hb;
}

const sinceHoursAgo = (h: number) => async () => new Date(NOW.getTime() - h * HOUR);
/** NG-423 K2-A: one fixed key for the fan-out's read-failed alert, whichever caller raised it. */
const READ_FAILED_KEY = 'call-changes:call-change-fanout-scheduled-since-read-failed';
const staleCalls = () =>
  vi.mocked(recordAlert).mock.calls.filter(([a]) => a.dedupeKey === 'call-changes:hb-never-stale');

describe('NG-423: a fan-out that has never succeeded is alerted after the stale limit', () => {
  beforeEach(() => {
    vi.mocked(recordAlert).mockClear();
    vi.mocked(resolveAlerts).mockClear();
  });

  it('scheduled 48 h ago, never succeeded: one error alert, marked as never-ok', async () => {
    await alertIfFanoutStale(neverRunHeartbeat(), NOW, 'k1_daily_calls', sinceHoursAgo(48));
    const calls = staleCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      level: 'error',
      source: 'call-changes',
      meta: { never: true, hoursSince: 48, seenBy: 'k1_daily_calls' },
    });
    expect(calls[0]?.[0].meta).toHaveProperty('neverOkSince');
    expect(calls[0]?.[0].message).toContain('has ever succeeded');
  });

  it('scheduled 12 h ago, never succeeded (a fresh install): no alert', async () => {
    await alertIfFanoutStale(neverRunHeartbeat(), NOW, 'k1_daily_calls', sinceHoursAgo(12));
    expect(staleCalls()).toHaveLength(0);
  });

  it('exactly the limit (36 h) is not stale: no alert (same <= rule as the heartbeat path)', async () => {
    await alertIfFanoutStale(neverRunHeartbeat(), NOW, 'k1_daily_calls', sinceHoursAgo(36));
    expect(staleCalls()).toHaveLength(0);
  });

  it('no expected-since reader passed: nothing is raised (the pre-NG-423 behaviour)', async () => {
    await alertIfFanoutStale(neverRunHeartbeat(), NOW, 'k1_daily_calls');
    expect(staleCalls()).toHaveLength(0);
  });

  it('the reader has no row (crontab not registered yet): no alert', async () => {
    await alertIfFanoutStale(neverRunHeartbeat(), NOW, 'k1_daily_calls', async () => null);
    expect(staleCalls()).toHaveLength(0);
  });

  it('the reader throws: no stale alert, but a visible read-failed error alert; no throw', async () => {
    await expect(
      alertIfFanoutStale(neverRunHeartbeat(), NOW, 'k1_daily_calls', async () => {
        throw new Error('permission denied for schema graphile_worker');
      })
    ).resolves.toBeUndefined();
    expect(staleCalls()).toHaveLength(0);
    const readFailed = vi
      .mocked(recordAlert)
      .mock.calls.filter(([a]) => a.dedupeKey === READ_FAILED_KEY);
    expect(readFailed).toHaveLength(1);
    expect(readFailed[0]?.[0]).toMatchObject({ level: 'error', source: 'call-changes', meta: { seenBy: 'k1_daily_calls' } });
    // The error text is not stored (it may name the connection).
    expect(JSON.stringify(readFailed[0]?.[0])).not.toContain('permission denied');
  });

  it('a successful read after a read failure closes the read-failed alert', async () => {
    await alertIfFanoutStale(neverRunHeartbeat(), NOW, 'k1_daily_calls', async () => {
      throw new Error('connection reset');
    });
    vi.mocked(resolveAlerts).mockClear();
    await alertIfFanoutStale(neverRunHeartbeat(), NOW, 'k1_daily_calls', sinceHoursAgo(12));
    const closed = vi
      .mocked(resolveAlerts)
      .mock.calls.filter(([sel]) => (sel.meta as Record<string, unknown>)?.alertDedupeKey === READ_FAILED_KEY);
    expect(closed).toHaveLength(1);
  });

  // NG-423 K2-A: the read-failed alert is keyed by the fan-out, not by the caller. A failure seen by
  // the sweep must close when the sync later succeeds (and the other way round).
  it('a read failure in the sweep is closed by a later successful sync (cross-source)', async () => {
    await alertIfFanoutStale(neverRunHeartbeat(), NOW, 'alerts-sweep', async () => {
      throw new Error('connection reset');
    });
    const raised = vi.mocked(recordAlert).mock.calls.filter(([a]) => a.dedupeKey === READ_FAILED_KEY);
    expect(raised).toHaveLength(1);

    vi.mocked(resolveAlerts).mockClear();
    const hb = neverRunHeartbeat();
    await carryCallChanges([EVENT], 'k1_daily_calls', async () => ok(), {
      now: NOW,
      loadReplay: async () => [],
      heartbeat: hb,
    });
    expect(hb.last?.getTime()).toBe(NOW.getTime());
    const closed = vi
      .mocked(resolveAlerts)
      .mock.calls.filter(([sel]) => (sel.meta as Record<string, unknown>)?.alertDedupeKey === READ_FAILED_KEY);
    expect(closed).toHaveLength(1);
  });

  it('once a heartbeat exists, the sweep raises no read-failed alert (and closes a standing one)', async () => {
    const hb = neverRunHeartbeat();
    hb.last = new Date(NOW.getTime() - HOUR);
    vi.mocked(resolveAlerts).mockClear();
    await alertIfFanoutStale(hb, NOW, 'alerts-sweep', async () => {
      throw new Error('connection reset');
    });
    expect(vi.mocked(recordAlert).mock.calls.filter(([a]) => a.dedupeKey === READ_FAILED_KEY)).toHaveLength(0);
    const closed = vi
      .mocked(resolveAlerts)
      .mock.calls.filter(([sel]) => (sel.meta as Record<string, unknown>)?.alertDedupeKey === READ_FAILED_KEY);
    expect(closed).toHaveLength(1);
  });

  it('a failing alert write is logged, not thrown: the sync path keeps its work (NG-423 K2-1)', async () => {
    vi.mocked(recordAlert).mockRejectedValueOnce(new Error('db down'));
    await expect(alertIfFanoutStale(neverRunHeartbeat(), NOW, 'k1_daily_calls', sinceHoursAgo(48))).resolves.toBeUndefined();
  });

  it('a first success after the never-ok alert closes it, and the next run raises nothing', async () => {
    const hb = neverRunHeartbeat();
    const propagate = async () => ok();
    await carryCallChanges([EVENT], 'k1_daily_calls', propagate, {
      now: NOW,
      loadReplay: async () => [],
      heartbeat: hb,
      scheduledSince: sinceHoursAgo(48),
    });
    expect(staleCalls()).toHaveLength(1);

    // The successful run closes the standing alert by its dedupe key.
    const closed = vi.mocked(resolveAlerts).mock.calls.filter(
      ([sel]) => (sel.meta as Record<string, unknown>)?.alertDedupeKey === 'call-changes:hb-never-stale'
    );
    expect(closed).toHaveLength(1);
    expect(hb.last?.getTime()).toBe(NOW.getTime());

    // Next run (heartbeat now set): the never-ok branch is no longer taken, nothing new is raised.
    vi.mocked(recordAlert).mockClear();
    await carryCallChanges([EVENT], 'k1_daily_calls', propagate, {
      now: new Date(NOW.getTime() + 24 * HOUR),
      loadReplay: async () => [],
      heartbeat: hb,
      scheduledSince: sinceHoursAgo(48),
    });
    expect(staleCalls()).toHaveLength(0);
  });
});
