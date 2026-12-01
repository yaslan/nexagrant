import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * NG-418 (PR #494 review K3-a / K3-b / K3-c).
 *   K3-a  `carryCallChanges` alerts while the last successful fan-out is older than 48 h, and moves
 *         the heartbeat only on a run that read the replay and reached every tenant.
 *   K3-b  Two topics that differ only in case (`ABC`, `abc`) change in one run: each opportunity
 *         gets the change of the topic it names as written.
 *   K3-c  A replay read that fails raises a standing alert, not only a log line.
 * The live half of K3-a (real SystemAlert rows, dedupe) is tests/call-changes-stale.live.test.ts.
 */

vi.mock('@/lib/db', () => ({ prisma: { tenant: { findMany: vi.fn() } }, withTenant: vi.fn() }));
vi.mock('@/lib/notifications/preferences', () => ({ dispatchNotification: vi.fn() }));
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert: vi.fn(async () => ({ status: 'recorded' })) }));

import { dispatchNotification } from '@/lib/notifications/preferences';
import { recordAlert } from '@/lib/observability/system-alert';
import {
  CALL_CHANGE_STALE_HOURS,
  carryCallChanges,
  propagateInTenant,
  type FanoutHeartbeat,
  type PropagationResult,
  type TopicChangeEvent,
} from '@/lib/calls/call-changes';
import type { TenantTx } from '@/lib/db';

const NOW = new Date('2026-12-01T03:00:00.000Z');
const HOUR = 3_600_000;
const EVENT: TopicChangeEvent = { topicId: 'topic-1', identifier: 'HORIZON-X', changeId: 'change-1', fields: ['deadlines'] };
const ok = (over: Partial<PropagationResult> = {}): PropagationResult => ({
  tenants: 1,
  tenantsFailed: 0,
  opportunitiesFlagged: 0,
  notificationsDispatched: 0,
  opportunitiesWithoutRecipient: 0,
  errors: [],
  ...over,
});

function memoryHeartbeat(last: Date | null) {
  const marks: Date[] = [];
  const hb: FanoutHeartbeat = {
    key: 'hb-test',
    lastOk: async () => last,
    markOk: async (at) => {
      marks.push(at);
    },
  };
  return { hb, marks };
}

const staleCalls = () =>
  vi.mocked(recordAlert).mock.calls.filter(([a]) => a.dedupeKey === 'call-changes:hb-test-stale');

describe('NG-418 K3-a: a fan-out that has not succeeded for 48 h is alerted', () => {
  beforeEach(() => vi.mocked(recordAlert).mockClear());

  it('the stale limit sits inside the 72 h replay window', () => {
    expect(CALL_CHANGE_STALE_HOURS).toBe(48);
  });

  it('49 h since the last success: one error alert under a fixed dedupeKey', async () => {
    const { hb } = memoryHeartbeat(new Date(NOW.getTime() - 49 * HOUR));
    await carryCallChanges([EVENT], 'k1_daily_calls', async () => ok(), { now: NOW, loadReplay: async () => [], heartbeat: hb });
    expect(staleCalls()).toHaveLength(1);
    expect(staleCalls()[0]?.[0]).toMatchObject({
      level: 'error',
      source: 'call-changes',
      meta: { lastOkAt: '2026-11-29T02:00:00.000Z', hoursSince: 49, replayWindowHours: 72, seenBy: 'k1_daily_calls' },
    });
  });

  it('47 h, or no heartbeat yet: no alert', async () => {
    for (const last of [new Date(NOW.getTime() - 47 * HOUR), null]) {
      const { hb } = memoryHeartbeat(last);
      await carryCallChanges([EVENT], 'k1_daily_calls', async () => ok(), { now: NOW, loadReplay: async () => [], heartbeat: hb });
    }
    expect(staleCalls()).toHaveLength(0);
  });

  it('moves the heartbeat only when the replay was read and every tenant was reached', async () => {
    const run = async (propagate: () => Promise<PropagationResult>, loadReplay: () => Promise<TopicChangeEvent[]>, current = [EVENT]) => {
      const { hb, marks } = memoryHeartbeat(null);
      await carryCallChanges(current, 'k1_daily_calls', propagate, { now: NOW, loadReplay, heartbeat: hb });
      return marks.length;
    };
    const none = async () => [];
    const broken = async (): Promise<TopicChangeEvent[]> => {
      throw new Error('read failed');
    };
    expect(await run(async () => ok(), none)).toBe(1);
    expect(await run(async () => ok(), none, [])).toBe(1); // nothing to carry is a success too
    expect(await run(async () => ok({ tenantsFailed: 1 }), none)).toBe(0);
    expect(await run(async () => { throw new Error('down'); }, none)).toBe(0);
    expect(await run(async () => ok(), broken)).toBe(0);
    expect(await run(async () => ok(), broken, [])).toBe(0);
  });

  it('a heartbeat that cannot be read or written does not fail the sync', async () => {
    const hb: FanoutHeartbeat = {
      key: 'hb-test',
      lastOk: async () => {
        throw new Error('db down');
      },
      markOk: async () => {
        throw new Error('db down');
      },
    };
    const summary = await carryCallChanges([EVENT], 'k1_daily_calls', async () => ok(), { now: NOW, loadReplay: async () => [], heartbeat: hb });
    expect(summary).toMatchObject({ topics: 1, fanoutFailed: false });
  });
});

describe('NG-418 K3-c: a replay read that fails raises a standing alert', () => {
  beforeEach(() => vi.mocked(recordAlert).mockClear());

  it('alerts under <source>:call-change-replay-failed, without the error text; this run is still carried', async () => {
    const seen: string[] = [];
    const { hb } = memoryHeartbeat(null);
    const summary = await carryCallChanges(
      [EVENT],
      'tr_agency_calls',
      async (events) => {
        seen.push(...events.map((e) => e.changeId));
        return ok();
      },
      {
        now: NOW,
        heartbeat: hb,
        loadReplay: async () => {
          throw new Error('connect ECONNREFUSED postgresql://user:pw@db/fabrika');
        },
      }
    );
    expect(seen).toEqual(['change-1']);
    expect(summary).toMatchObject({ topics: 1, replayed: 0 });
    const replayAlerts = vi.mocked(recordAlert).mock.calls.filter(([a]) => a.dedupeKey === 'tr_agency_calls:call-change-replay-failed');
    expect(replayAlerts).toHaveLength(1);
    expect(replayAlerts[0]?.[0]).toMatchObject({ level: 'error', source: 'tr_agency_calls' });
    expect(JSON.stringify(replayAlerts[0]?.[0])).not.toContain('ECONNREFUSED');
  });

  it('a replay read that works raises no replay alert', async () => {
    const { hb } = memoryHeartbeat(null);
    await carryCallChanges([EVENT], 'tr_agency_calls', async () => ok(), { now: NOW, heartbeat: hb, loadReplay: async () => [] });
    expect(vi.mocked(recordAlert)).not.toHaveBeenCalled();
  });
});

/** Opportunities in memory, matched as Postgres `in … mode: 'insensitive'` would. */
function fakeTx(opportunities: Array<{ id: string; topicId: string }>) {
  const updates: Array<{ id: string; changeId: string }> = [];
  const tx = {
    opportunity: {
      findMany: vi.fn(async ({ where }: { where: { topicId: { in: string[] } } }) =>
        opportunities
          .filter((o) => where.topicId.in.some((k) => k.toLowerCase() === o.topicId.toLowerCase()))
          .map((o) => ({ ...o, ownerId: 'u1', workspaceId: 'w1', g0ReapprovalRequiredAt: null, createdAt: new Date(0) }))
      ),
      updateMany: vi.fn(async (arg: { where: { id: string }; data: { g0ReapprovalChangeId: string } }) => {
        updates.push({ id: arg.where.id, changeId: arg.data.g0ReapprovalChangeId });
        return { count: 1 };
      }),
    },
    gateDecision: { findMany: vi.fn(async () => []) },
    membership: { findMany: vi.fn(async () => [{ userId: 'u1' }]) },
  };
  return { tx: tx as unknown as TenantTx, updates };
}

describe('NG-418 K3-b: topics differing only in case each keep their own change', () => {
  beforeEach(() => {
    vi.mocked(dispatchNotification).mockReset();
    vi.mocked(dispatchNotification).mockResolvedValue({ panel: true, email: false } as never);
  });
  const UPPER: TopicChangeEvent = { topicId: 'T1', identifier: 'ABC', changeId: 'change-ABC', fields: ['deadlines'] };
  const LOWER: TopicChangeEvent = { topicId: 'T2', identifier: 'abc', changeId: 'change-abc', fields: ['status'] };

  it.each([
    ['ABC first', [UPPER, LOWER]],
    ['abc first', [LOWER, UPPER]],
  ])('%s: O1 (ABC) gets change-ABC, O2 (abc) gets change-abc, and each is notified with its topic', async (_, events) => {
    const { tx, updates } = fakeTx([
      { id: 'O1', topicId: 'ABC' },
      { id: 'O2', topicId: 'abc' },
      { id: 'O3', topicId: 'T2' },
    ]);
    await propagateInTenant(tx, 'tenant-1', events, NOW);
    expect(updates).toEqual([
      { id: 'O1', changeId: 'change-ABC' },
      { id: 'O2', changeId: 'change-abc' },
      { id: 'O3', changeId: 'change-abc' },
    ]);
    const payloads = vi.mocked(dispatchNotification).mock.calls.map(([, n]) => n.payload);
    expect(payloads.map((p) => [p.opportunityId, p.topicIdentifier, p.changeId])).toEqual([
      ['O1', 'ABC', 'change-ABC'],
      ['O2', 'abc', 'change-abc'],
      ['O3', 'abc', 'change-abc'],
    ]);
  });

  it('no exact match: the lowest identifier wins in either order, and its newest change is applied', async () => {
    const OLDER: TopicChangeEvent = { ...UPPER, changeId: 'change-ABC-old', at: '2026-11-30T03:00:00.000Z' };
    for (const events of [[OLDER, UPPER, LOWER], [LOWER, OLDER, UPPER]]) {
      const { tx, updates } = fakeTx([{ id: 'O-mixed', topicId: 'Abc' }]);
      await propagateInTenant(tx, 'tenant-1', events, NOW);
      expect(updates).toEqual([{ id: 'O-mixed', changeId: 'change-ABC' }]);
    }
  });

  it('K3-1: an exact match with two changes in the window applies the newest one, in either order', async () => {
    const OLD: TopicChangeEvent = { ...UPPER, changeId: 'change-ABC-old', at: '2026-11-30T03:00:00.000Z' };
    const NEW: TopicChangeEvent = { ...UPPER, changeId: 'change-ABC-new', at: '2026-11-30T05:00:00.000Z' };
    for (const events of [[OLD, NEW], [NEW, OLD]]) {
      const { tx, updates } = fakeTx([{ id: 'O-exact', topicId: 'ABC' }]);
      await propagateInTenant(tx, 'tenant-1', events, NOW);
      expect(updates).toEqual([{ id: 'O-exact', changeId: 'change-ABC-new' }]);
    }
  });

  it('a single topic is still matched in any case (NG-417 K3-4 unchanged)', async () => {
    const { tx, updates } = fakeTx([{ id: 'O-lower', topicId: 'horizon-x' }]);
    await propagateInTenant(tx, 'tenant-1', [EVENT], NOW);
    expect(updates).toEqual([{ id: 'O-lower', changeId: 'change-1' }]);
  });
});
