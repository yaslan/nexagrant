/**
 * NG-48 (BE-07, spec §17.3): a call change is recorded and every linked opportunity is sent back
 * to G0 re-approval with a warning.
 *
 * The card's test: one warning per changed field, none for an unchanged one. `diffTopic` is the
 * per-field decision; `planTopicChange` the record (with its `tz`); `propagateInTenant` the flag
 * and the notification; `carryCallChanges` the sync's failure rule.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({ prisma: { tenant: { findMany: vi.fn() } }, withTenant: vi.fn() }));
vi.mock('@/lib/notifications/preferences', () => ({ dispatchNotification: vi.fn() }));
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert: vi.fn(async () => ({ status: 'recorded' })) }));

import { prisma } from '@/lib/db';
import { dispatchNotification } from '@/lib/notifications/preferences';
import { recordAlert } from '@/lib/observability/system-alert';
import { NOTIFICATION_TYPE_EVENT } from '@/lib/notifications/events';
import { renderNotification } from '@/lib/notifications/render';
import {
  CALL_CHANGE_LOG_MAX,
  CALL_CHANGE_REPLAY_HOURS,
  TOPIC_FOLD_FROM,
  TOPIC_FOLD_TO,
  TRACKED_TOPIC_FIELDS,
  appendChangeLog,
  buildChangeEntry,
  callChangedDedupeKey,
  carryCallChanges,
  changeTz,
  diffTopic,
  planTopicChange,
  presentCallChanges,
  propagateCallChanges,
  propagateInTenant,
  readChangeLog,
  toCallChangeEntries,
  topicMatchKey,
  type TopicChangeEvent,
  type TopicChangeRow,
} from '@/lib/calls/call-changes';
import type { TenantTx } from '@/lib/db';

const NOW = new Date('2026-11-30T10:00:00.000Z');
const DEADLINE = { stage: 1, at: '2027-02-17T16:00:00.000Z', tz: 'Europe/Brussels' };

function topic(over: Partial<TopicChangeRow> = {}): TopicChangeRow {
  return {
    id: 'topic-1',
    identifier: 'HORIZON-CL5-2027-D4-01',
    changeLog: [],
    title: 'Hydrogen valleys',
    status: 'OPEN',
    deadlines: [DEADLINE],
    budgetPerProjectCents: 500_000_000n,
    numProjects: 3,
    typeOfAction: 'HORIZON-IA',
    isLumpSum: true,
    isTwoStage: false,
    eligibility: { countries: ['TR', 'DE'] },
    ...over,
  } as TopicChangeRow;
}

/** What the sync would write for the same call: the stored values, re-shaped as the adapter sends them. */
function sameAsSync(t: TopicChangeRow) {
  return {
    title: t.title,
    status: t.status,
    deadlines: [{ ...DEADLINE, at: new Date(DEADLINE.at) }],
    budgetPerProjectCents: BigInt(t.budgetPerProjectCents ?? 0),
    numProjects: t.numProjects,
    typeOfAction: t.typeOfAction,
    isLumpSum: t.isLumpSum,
    isTwoStage: t.isTwoStage,
    eligibility: { countries: ['TR', 'DE'] },
  };
}

describe('diffTopic: one warning per changed field, none for an unchanged one', () => {
  const before = topic();

  it('nothing changed → no field, so no record and no warning', () => {
    expect(diffTopic(before, sameAsSync(before))).toEqual([]);
    expect(planTopicChange(before, sameAsSync(before), { actor: 'sync:sedia', now: NOW })).toEqual({ entry: null, event: null });
  });

  const CHANGES: Record<(typeof TRACKED_TOPIC_FIELDS)[number], unknown> = {
    title: 'Hydrogen valleys (revised)',
    status: 'CLOSED',
    deadlines: [{ ...DEADLINE, at: '2027-03-03T16:00:00.000Z' }],
    budgetPerProjectCents: 400_000_000n,
    numProjects: 4,
    typeOfAction: 'HORIZON-RIA',
    isLumpSum: false,
    isTwoStage: true,
    eligibility: { countries: ['DE'] },
  };

  it.each(TRACKED_TOPIC_FIELDS)('%s changed alone → exactly that field', (field) => {
    const after = { ...sameAsSync(before), [field]: CHANGES[field] };
    const fields = diffTopic(before, after);
    expect(fields.map((f) => f.field)).toEqual([field]);
  });

  it('two fields changed → two entries, in the tracked order', () => {
    const after = { ...sameAsSync(before), status: 'CLOSED', title: 'New title' };
    expect(diffTopic(before, after).map((f) => f.field)).toEqual(['title', 'status']);
  });

  it('a field the write does not supply is not a change', () => {
    expect(diffTopic(before, { title: before.title })).toEqual([]);
  });

  it('description / keywords are not tracked: a re-worded text is no change', () => {
    expect(diffTopic(before, { ...sameAsSync(before), description: 'reworded', keywords: ['x'] } as never)).toEqual([]);
  });

  it('key order, Date vs ISO string and bigint vs string do not count as changes', () => {
    const shuffled = {
      ...sameAsSync(before),
      deadlines: [{ tz: 'Europe/Brussels', at: '2027-02-17T16:00:00Z', stage: 1 }],
      eligibility: { countries: ['TR', 'DE'] },
    };
    expect(diffTopic(before, shuffled)).toEqual([]);
  });

  it('a moved deadline records from and to', () => {
    const [change] = diffTopic(before, { deadlines: CHANGES.deadlines });
    expect(change).toEqual({
      field: 'deadlines',
      from: [{ stage: 1, at: '2027-02-17T16:00:00.000Z', tz: 'Europe/Brussels' }],
      to: [{ stage: 1, at: '2027-03-03T16:00:00.000Z', tz: 'Europe/Brussels' }],
    });
  });
});

describe('the change record carries its time and its time zone', () => {
  it('tz is the call deadline zone', () => {
    const plan = planTopicChange(topic(), { status: 'CLOSED' }, { actor: 'sync:sedia', now: NOW });
    const entry = plan.entry;
    expect(entry).toMatchObject({ at: '2026-11-30T10:00:00.000Z', tz: 'Europe/Brussels', actor: 'sync:sedia' });
    expect(entry?.fields).toEqual([{ field: 'status', from: 'OPEN', to: 'CLOSED' }]);
    expect(plan.event).toEqual({
      topicId: 'topic-1',
      identifier: 'HORIZON-CL5-2027-D4-01',
      changeId: entry?.id,
      fields: ['status'],
    });
  });

  it('no deadline zone, or an invalid one → UTC, never absent', () => {
    expect(changeTz([])).toBe('UTC');
    expect(changeTz([{ at: '2027-01-01T00:00:00Z', tz: 'Mars/Olympus' }])).toBe('UTC');
    expect(changeTz(null)).toBe('UTC');
    expect(buildChangeEntry({ fields: [], at: NOW, tz: 'Not/AZone', actor: 'x' }).tz).toBe('UTC');
  });

  it('a stored entry without tz is read back as UTC', () => {
    const log = [{ id: 'a', at: NOW.toISOString(), actor: 'sync:x', fields: [{ field: 'status', from: 'OPEN', to: 'CLOSED' }] }];
    expect(readChangeLog(log)[0]?.tz).toBe('UTC');
  });

  it('the screen shape (PR #483 CallChangeEntry) is newest first with tz', () => {
    const a = buildChangeEntry({ id: 'a', fields: [{ field: 'title', from: 'x', to: 'y' }], at: NOW, tz: 'Europe/Brussels', actor: 'sync:sedia' });
    const b = buildChangeEntry({ id: 'b', fields: [{ field: 'status', from: 'OPEN', to: 'CLOSED' }, { field: 'deadlines', from: [], to: [] }], at: NOW, tz: 'UTC', actor: 'sync:sedia' });
    expect(toCallChangeEntries([a, b])).toEqual([
      { id: 'b', at: NOW.toISOString(), tz: 'UTC', actor: 'sync:sedia', change: 'status,deadlines', fields: ['status', 'deadlines'] },
      { id: 'a', at: NOW.toISOString(), tz: 'Europe/Brussels', actor: 'sync:sedia', change: 'title', fields: ['title'] },
    ]);
  });

  it('the call detail rows carry each record\'s tz and name the actor and fields in the reader\'s labels', () => {
    const labels = {
      field: (f: string) => `L:${f}`,
      syncActor: (source: string) => `Sync(${source})`,
      join: (l: string[]) => l.join(' + '),
    };
    const a = buildChangeEntry({ id: 'a', fields: [{ field: 'deadlines', from: [], to: [] }], at: NOW, tz: 'Europe/Brussels', actor: 'sync:k1' });
    const b = buildChangeEntry({ id: 'b', fields: [{ field: 'status', from: 'OPEN', to: 'CLOSED' }, { field: 'numProjects', from: 1, to: 2 }], at: NOW, tz: 'Europe/Istanbul', actor: 'sync:tr-agency:tubitak' });
    // A legacy row without tz, an entry whose only field is no longer tracked, and a person actor.
    const legacy = { id: 'c', at: NOW.toISOString(), actor: 'Ayşe Demir', fields: [{ field: 'title', from: 'x', to: 'y' }] };
    const untracked = { id: 'd', at: NOW.toISOString(), tz: 'UTC', actor: 'sync:k1', fields: [{ field: 'description', from: 'x', to: 'y' }] };
    expect(presentCallChanges([a, b, legacy, untracked], labels)).toEqual([
      { id: 'c', at: NOW.toISOString(), tz: 'UTC', actor: 'Ayşe Demir', change: 'L:title' },
      { id: 'b', at: NOW.toISOString(), tz: 'Europe/Istanbul', actor: 'Sync(tr-agency:tubitak)', change: 'L:status + L:numProjects' },
      { id: 'a', at: NOW.toISOString(), tz: 'Europe/Brussels', actor: 'Sync(k1)', change: 'L:deadlines' },
    ]);
    expect(presentCallChanges(null, labels)).toEqual([]);
    expect(presentCallChanges('not a log', labels)).toEqual([]);
  });

  it('every tracked field has a label in both locales', async () => {
    const en = (await import('../messages/en.json')).default as { callDetails: { historyField: Record<string, string> } };
    const tr = (await import('../messages/tr.json')).default as { callDetails: { historyField: Record<string, string> } };
    for (const field of TRACKED_TOPIC_FIELDS) {
      expect(en.callDetails.historyField[field], `en ${field}`).toBeTruthy();
      expect(tr.callDetails.historyField[field], `tr ${field}`).toBeTruthy();
    }
  });
});

describe('the log is capped and survives bad rows', () => {
  it(`keeps the newest ${CALL_CHANGE_LOG_MAX}`, () => {
    const old = Array.from({ length: CALL_CHANGE_LOG_MAX }, (_, i) =>
      buildChangeEntry({ id: `e${i}`, fields: [], at: NOW, tz: 'UTC', actor: 'x' }),
    );
    const next = buildChangeEntry({ id: 'new', fields: [], at: NOW, tz: 'UTC', actor: 'x' });
    const log = appendChangeLog(old, next);
    expect(log).toHaveLength(CALL_CHANGE_LOG_MAX);
    expect(log[0]?.id).toBe('e1');
    expect(log.at(-1)?.id).toBe('new');
  });

  it('a malformed stored log does not throw', () => {
    expect(readChangeLog('oops')).toEqual([]);
    expect(readChangeLog([null, 1, { id: 'x' }])).toEqual([]);
    const plan = planTopicChange(topic({ changeLog: 'oops' as never }), { status: 'CLOSED' }, { actor: 'a', now: NOW });
    expect(plan.entry?.fields).toEqual([{ field: 'status', from: 'OPEN', to: 'CLOSED' }]);
  });
});

/** A tenant transaction over in-memory rows, enough for propagateInTenant. */
function fakeTx(opts: {
  opportunities: Array<Record<string, unknown>>;
  members?: Array<{ userId: string; role: string }>;
  /** Passed G0 decisions, for the replay guard (NG-417 K3-3). */
  g0Passes?: Array<{ opportunityId: string; decidedAt: Date }>;
}) {
  const updates: Array<{ where: unknown; data: unknown }> = [];
  // Mirrors the SQL fold: lower(translate(topicId COLLATE "C", FROM, TO)). Under "C" lower() is ASCII-only.
  const foldC = (s: string) =>
    [...s]
      .map((ch) => {
        const i = [...TOPIC_FOLD_FROM].indexOf(ch);
        return i >= 0 ? ([...TOPIC_FOLD_TO][i] ?? ch) : ch;
      })
      .join('')
      .replace(/[A-Z]/g, (c) => c.toLowerCase());
  const tx = {
    $queryRaw: vi.fn(async (q: { values: unknown[] }) => {
      const keys = q.values.slice(1) as string[];
      return opts.opportunities
        .filter((o) => o.deletedAt == null && keys.includes(foldC(String(o.topicId))))
        .map((o) => ({ id: String(o.id) }));
    }),
    opportunity: {
      findMany: vi.fn(async ({ where }: { where: { OR: [{ topicId: { in: string[] } }, { id: { in: string[] } }]; status: { in: string[] } } }) =>
        opts.opportunities.filter(
          (o) =>
            (where.OR[0].topicId.in.includes(String(o.topicId)) || where.OR[1].id.in.includes(String(o.id))) &&
            where.status.in.includes(String(o.status)) &&
            o.deletedAt == null,
        ),
      ),
      updateMany: vi.fn(async (arg: { where: unknown; data: unknown }) => {
        updates.push(arg);
        return { count: 1 };
      }),
    },
    gateDecision: {
      findMany: vi.fn(async ({ where }: { where: { opportunityId: { in: string[] }; decidedAt: { gte: Date } } }) =>
        (opts.g0Passes ?? []).filter(
          (d) => where.opportunityId.in.includes(d.opportunityId) && d.decidedAt.getTime() >= where.decidedAt.gte.getTime(),
        ),
      ),
    },
    membership: {
      findMany: vi.fn(async ({ where }: { where: { userId?: { in: string[] }; role?: string } }) =>
        (opts.members ?? []).filter(
          (m) => (!where.userId || where.userId.in.includes(m.userId)) && (!where.role || m.role === where.role),
        ),
      ),
    },
  };
  return { tx: tx as unknown as TenantTx, updates, raw: tx };
}

const EVENT: TopicChangeEvent = {
  topicId: 'topic-1',
  identifier: 'HORIZON-CL5-2027-D4-01',
  changeId: 'change-1',
  fields: ['deadlines', 'status'],
};

describe('propagateInTenant: linked opportunities go back to G0 and are warned', () => {
  beforeEach(() => {
    vi.mocked(dispatchNotification).mockReset();
    vi.mocked(dispatchNotification).mockResolvedValue({ panel: true, email: false } as never);
  });

  it('matches by Topic.id and by identifier; skips other calls, archived and closed opportunities', async () => {
    const { tx, updates } = fakeTx({
      opportunities: [
        { id: 'o-by-id', topicId: 'topic-1', status: 'ACTIVE', ownerId: 'u1', workspaceId: 'w1', g0ReapprovalRequiredAt: null },
        { id: 'o-by-ident', topicId: 'HORIZON-CL5-2027-D4-01', status: 'ABOVE_THRESHOLD', ownerId: 'u1', workspaceId: 'w1', g0ReapprovalRequiredAt: null },
        { id: 'o-other', topicId: 'topic-9', status: 'ACTIVE', ownerId: 'u1', workspaceId: 'w1', g0ReapprovalRequiredAt: null },
        { id: 'o-archived', topicId: 'topic-1', status: 'ACTIVE', ownerId: 'u1', workspaceId: 'w1', deletedAt: NOW, g0ReapprovalRequiredAt: null },
        { id: 'o-withdrawn', topicId: 'topic-1', status: 'WITHDRAWN', ownerId: 'u1', workspaceId: 'w1', g0ReapprovalRequiredAt: null },
      ],
      members: [{ userId: 'u1', role: 'MEMBER' }],
    });

    const counts = await propagateInTenant(tx, 'tenant-1', [EVENT], NOW);

    expect(counts).toEqual({ opportunitiesFlagged: 2, notificationsDispatched: 2, opportunitiesWithoutRecipient: 0 });
    expect(updates).toEqual([
      { where: { id: 'o-by-id', tenantId: 'tenant-1' }, data: { g0ReapprovalRequiredAt: NOW, g0ReapprovalChangeId: 'change-1' } },
      { where: { id: 'o-by-ident', tenantId: 'tenant-1' }, data: { g0ReapprovalRequiredAt: NOW, g0ReapprovalChangeId: 'change-1' } },
    ]);
    expect(dispatchNotification).toHaveBeenCalledWith(tx, {
      tenantId: 'tenant-1',
      userId: 'u1',
      type: 'CALL_CHANGED',
      workspaceId: 'w1',
      payload: { opportunityId: 'o-by-id', topicIdentifier: 'HORIZON-CL5-2027-D4-01', changeId: 'change-1', fields: 'deadlines,status' },
      dedupeKey: callChangedDedupeKey('o-by-id', 'change-1'),
    });
  });

  it('an already pending opportunity keeps its first time and takes the newest change id', async () => {
    const first = new Date('2026-11-01T00:00:00.000Z');
    const { tx, updates } = fakeTx({
      opportunities: [{ id: 'o1', topicId: 'topic-1', status: 'ACTIVE', ownerId: 'u1', workspaceId: 'w1', g0ReapprovalRequiredAt: first }],
      members: [{ userId: 'u1', role: 'MEMBER' }],
    });
    await propagateInTenant(tx, 'tenant-1', [EVENT], NOW);
    expect(updates[0]?.data).toEqual({ g0ReapprovalRequiredAt: first, g0ReapprovalChangeId: 'change-1' });
  });

  it('an owner who left the tenant → every TENANT_OWNER is warned instead', async () => {
    const { tx } = fakeTx({
      opportunities: [{ id: 'o1', topicId: 'topic-1', status: 'ACTIVE', ownerId: 'gone', workspaceId: 'w1', g0ReapprovalRequiredAt: null }],
      members: [
        { userId: 'boss-a', role: 'TENANT_OWNER' },
        { userId: 'boss-b', role: 'TENANT_OWNER' },
      ],
    });
    const counts = await propagateInTenant(tx, 'tenant-1', [EVENT], NOW);
    expect(vi.mocked(dispatchNotification).mock.calls.map(([, n]) => n.userId)).toEqual(['boss-a', 'boss-b']);
    expect(counts.notificationsDispatched).toBe(2);
  });

  it('nobody to warn: the opportunity is still flagged and counted as without recipient', async () => {
    const { tx, updates } = fakeTx({
      opportunities: [{ id: 'o1', topicId: 'topic-1', status: 'ACTIVE', ownerId: null, workspaceId: 'w1', g0ReapprovalRequiredAt: null }],
    });
    const counts = await propagateInTenant(tx, 'tenant-1', [EVENT], NOW);
    expect(updates).toHaveLength(1);
    expect(counts).toEqual({ opportunitiesFlagged: 1, notificationsDispatched: 0, opportunitiesWithoutRecipient: 1 });
    expect(dispatchNotification).not.toHaveBeenCalled();
  });

  it('a repeat (dedupeKey already used) is not counted as a new warning', async () => {
    vi.mocked(dispatchNotification).mockResolvedValue({ panel: false, email: false } as never);
    const { tx } = fakeTx({
      opportunities: [{ id: 'o1', topicId: 'topic-1', status: 'ACTIVE', ownerId: 'u1', workspaceId: 'w1', g0ReapprovalRequiredAt: null }],
      members: [{ userId: 'u1', role: 'MEMBER' }],
    });
    expect((await propagateInTenant(tx, 'tenant-1', [EVENT], NOW)).notificationsDispatched).toBe(0);
  });

  // NG-48 K3-1: the dedupe key carries the change id, so a second change on the same call is a
  // second warning, not swallowed by the first one's key.
  it('a second change on the same call is a new warning: the dedupe key carries the change id', async () => {
    const { tx } = fakeTx({
      opportunities: [{ id: 'o1', topicId: 'topic-1', status: 'ACTIVE', ownerId: 'u1', workspaceId: 'w1', g0ReapprovalRequiredAt: null }],
      members: [{ userId: 'u1', role: 'MEMBER' }],
    });
    await propagateInTenant(tx, 'tenant-1', [EVENT], NOW);
    await propagateInTenant(tx, 'tenant-1', [{ ...EVENT, changeId: 'change-2' }], NOW);

    const keys = vi.mocked(dispatchNotification).mock.calls.map(([, n]) => n.dedupeKey);
    expect(keys).toEqual([callChangedDedupeKey('o1', 'change-1'), callChangedDedupeKey('o1', 'change-2')]);
    expect(new Set(keys).size).toBe(2);
  });

  it('no events → no read at all', async () => {
    const { tx, raw } = fakeTx({ opportunities: [] });
    await propagateInTenant(tx, 'tenant-1', [], NOW);
    expect(raw.opportunity.findMany).not.toHaveBeenCalled();
  });
});

describe('propagateCallChanges / carryCallChanges: one tenant failing does not stop the rest', () => {
  beforeEach(() => {
    vi.mocked(recordAlert).mockClear();
    vi.mocked(prisma.tenant.findMany).mockReset();
  });

  it('every live tenant runs in its own scope; a failing one is counted', async () => {
    vi.mocked(prisma.tenant.findMany).mockResolvedValueOnce([{ id: 't1' }, { id: 't2' }, { id: 't3' }] as never);
    const seen: string[] = [];
    const result = await propagateCallChanges([EVENT], {
      now: NOW,
      runTenant: async (tenantId, cb) => {
        seen.push(tenantId);
        if (tenantId === 't2') throw new Error('boom');
        return cb(fakeTx({ opportunities: [] }).tx);
      },
    });
    expect(seen).toEqual(['t1', 't2', 't3']);
    expect(result).toMatchObject({ tenants: 3, tenantsFailed: 1, errors: [{ scope: 'tenant', tenantId: 't2', reason: 'boom' }] });
    expect(vi.mocked(prisma.tenant.findMany).mock.calls[0]?.[0]).toMatchObject({ where: { deletedAt: null } });
  });

  it('no events → no tenant read', async () => {
    await propagateCallChanges([], {});
    expect(prisma.tenant.findMany).not.toHaveBeenCalled();
  });

  it('a tenant failure raises one standing alert; the sync still gets its counts', async () => {
    const summary = await carryCallChanges([EVENT], 'k1_daily_calls', async () => ({
      tenants: 2,
      tenantsFailed: 1,
      opportunitiesFlagged: 3,
      notificationsDispatched: 3,
      opportunitiesWithoutRecipient: 0,
      errors: [],
    }), { loadReplay: async () => [] });
    expect(summary).toEqual({ topics: 1, opportunitiesFlagged: 3, notificationsDispatched: 3, tenantsFailed: 1, fanoutFailed: false, replayed: 0 });
    expect(recordAlert).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'k1_daily_calls:call-change-fanout-failed', level: 'error' }));
  });

  it('a thrown fan-out does not fail the sync', async () => {
    const summary = await carryCallChanges([EVENT], 'tr_agency_calls', async () => {
      throw new Error('db down');
    }, { loadReplay: async () => [] });
    expect(summary).toMatchObject({ fanoutFailed: true, topics: 1 });
    expect(recordAlert).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'tr_agency_calls:call-change-fanout-failed' }));
  });

  it('nothing changed → nothing reported', async () => {
    expect(await carryCallChanges([], 'k1_daily_calls', undefined, { loadReplay: async () => [] })).toBeNull();
  });

  // NG-417 K3-3: a change whose fan-out was lost is carried by the next sync, even when that sync
  // sees no new difference; a change of this run is carried once, not again as a replay.
  it('the stored log of the replay window is carried again; this run wins on the same changeId', async () => {
    const replayed: TopicChangeEvent = { ...EVENT, changeId: 'lost', at: '2026-11-29T03:00:00.000Z' };
    const seen: TopicChangeEvent[][] = [];
    const sinceSeen: Date[] = [];
    const propagate = async (events: readonly TopicChangeEvent[]) => {
      seen.push([...events]);
      return { tenants: 1, tenantsFailed: 0, opportunitiesFlagged: 1, notificationsDispatched: 1, opportunitiesWithoutRecipient: 0, errors: [] };
    };
    const loadReplay = async (since: Date) => {
      sinceSeen.push(since);
      return [replayed, { ...EVENT, at: NOW.toISOString() }];
    };

    const quiet = await carryCallChanges([], 'k1_daily_calls', propagate, { now: NOW, loadReplay });
    expect(seen[0]?.map((e) => e.changeId)).toEqual(['lost', 'change-1']);
    expect(quiet).toMatchObject({ topics: 0, replayed: 2, fanoutFailed: false });
    expect(sinceSeen[0]?.toISOString()).toBe(new Date(NOW.getTime() - CALL_CHANGE_REPLAY_HOURS * 3_600_000).toISOString());

    const busy = await carryCallChanges([EVENT], 'k1_daily_calls', propagate, { now: NOW, loadReplay });
    expect(seen[1]).toEqual([replayed, EVENT]);
    expect(busy).toMatchObject({ topics: 1, replayed: 1 });
  });

  it('a failing replay read does not stop this run\'s changes', async () => {
    const seen: string[] = [];
    const summary = await carryCallChanges([EVENT], 'k1_daily_calls', async (events) => {
      seen.push(...events.map((e) => e.changeId));
      return { tenants: 1, tenantsFailed: 0, opportunitiesFlagged: 0, notificationsDispatched: 0, opportunitiesWithoutRecipient: 0, errors: [] };
    }, { loadReplay: async () => { throw new Error('read failed'); } });
    expect(seen).toEqual(['change-1']);
    expect(summary).toMatchObject({ topics: 1, replayed: 0 });
  });
});

describe('NG-417 K3-3: a replayed change does not undo a re-approval', () => {
  beforeEach(() => {
    vi.mocked(dispatchNotification).mockReset();
    vi.mocked(dispatchNotification).mockResolvedValue({ panel: true, email: null } as never);
  });
  const AT = '2026-11-29T03:00:00.000Z';
  const REPLAYED: TopicChangeEvent = { ...EVENT, at: AT };
  const opp = (id: string, createdAt: string) => ({
    id, topicId: 'topic-1', status: 'ACTIVE', ownerId: 'u1', workspaceId: 'w1', g0ReapprovalRequiredAt: null, createdAt: new Date(createdAt),
  });

  it('skips an opportunity whose G0 passed after the change, or that was created after it', async () => {
    const { tx, updates } = fakeTx({
      opportunities: [opp('o-pending', '2026-11-01T00:00:00Z'), opp('o-reapproved', '2026-11-01T00:00:00Z'), opp('o-new', '2026-11-29T09:00:00Z')],
      members: [{ userId: 'u1', role: 'MEMBER' }],
      g0Passes: [
        { opportunityId: 'o-reapproved', decidedAt: new Date('2026-11-29T12:00:00Z') },
        // An old pass, before the change, does not count.
        { opportunityId: 'o-pending', decidedAt: new Date('2026-11-20T12:00:00Z') },
      ],
    });
    const counts = await propagateInTenant(tx, 'tenant-1', [REPLAYED], NOW);
    expect(updates.map((u) => (u.where as { id: string }).id)).toEqual(['o-pending']);
    expect(counts.opportunitiesFlagged).toBe(1);
  });

  it("this run's own change (no `at`) is not guarded", async () => {
    const { tx, updates } = fakeTx({
      opportunities: [opp('o-reapproved', '2026-11-01T00:00:00Z')],
      members: [{ userId: 'u1', role: 'MEMBER' }],
      g0Passes: [{ opportunityId: 'o-reapproved', decidedAt: new Date('2026-11-29T12:00:00Z') }],
    });
    await propagateInTenant(tx, 'tenant-1', [EVENT], NOW);
    expect(updates).toHaveLength(1);
  });
});

describe('NG-417 K3-4: the topic reference is matched in any case', () => {
  beforeEach(() => {
    vi.mocked(dispatchNotification).mockReset();
    vi.mocked(dispatchNotification).mockResolvedValue({ panel: true, email: null } as never);
  });

  it('an identifier typed in lower case, with spaces, still reaches the opportunity', async () => {
    const { tx, updates, raw } = fakeTx({
      opportunities: [
        { id: 'o-lower', topicId: 'horizon-cl5-2027-d4-01', status: 'ACTIVE', ownerId: 'u1', workspaceId: 'w1', g0ReapprovalRequiredAt: null },
      ],
      members: [{ userId: 'u1', role: 'MEMBER' }],
    });
    const counts = await propagateInTenant(tx, 'tenant-1', [EVENT], NOW);
    expect(counts.opportunitiesFlagged).toBe(1);
    expect(updates[0]?.where).toEqual({ id: 'o-lower', tenantId: 'tenant-1' });
    // NG-419: the lowercase identifier reaches the opportunity through the folded id list (OR[1]).
    expect(raw.$queryRaw).toHaveBeenCalledTimes(1);
    expect(raw.opportunity.findMany.mock.calls[0]?.[0]).toMatchObject({ where: { OR: expect.any(Array) } });
  });

  it('topicMatchKey trims and folds case', () => {
    expect(topicMatchKey('  HORIZON-CL5-2027-D4-01 ')).toBe(topicMatchKey('horizon-cl5-2027-d4-01'));
  });

  // NG-419 K1: one fold map for both sides. The Turkish capitals fold with the ASCII ones, and the
  // dotted İ becomes a plain i (JS toLowerCase alone would give i + U+0307).
  it('topicMatchKey folds Ş Ğ Ç Ö Ü İ like the SQL translate() does; dotless ı is not folded to i', () => {
    expect(topicMatchKey('ŞANLIURFA-01')).toBe('şanliurfa-01');
    expect(topicMatchKey('ĞÜMÜŞHANE-01')).toBe('ğümüşhane-01');
    expect(topicMatchKey('ÇANAKKALE-ÖDEMİŞ-İSTANBUL')).toBe('çanakkale-ödemiş-istanbul');
    expect(topicMatchKey('ı')).toBe('ı');
    expect(topicMatchKey('I')).toBe('i');
  });

  // NG-419 K2-b: the unit tests run the fold on a mirror, so this test reads the SQL text as well:
  // a mutant that drops translate() from the query fails here, not only in the live suite.
  it('the propagation query folds with translate() under COLLATE "C", bound to the shared map', async () => {
    const { tx, raw } = fakeTx({ opportunities: [] });
    await propagateInTenant(tx, 'tenant-x', [
      { topicId: 'ŞANLIURFA-01', identifier: 'ŞANLIURFA-01', changeId: 'c-sql', fields: ['deadlines'] },
    ], NOW);
    const call = raw.$queryRaw.mock.calls[0]?.[0] as { sql: string; values: unknown[] } | undefined;
    // Prisma.sql renders each bound value as `?` in `.sql`; the FROM and TO maps are bound, not inlined.
    expect(call?.sql).toMatch(/lower\(translate\("topicId" COLLATE "C", \?, \?\)\)/);
    expect(call?.values).toContain(TOPIC_FOLD_FROM);
    expect(call?.values).toContain(TOPIC_FOLD_TO);
  });
});

describe('CALL_CHANGED notification type', () => {
  it('is the §13 "çağrı değişikliği" event, so the user preference applies', () => {
    expect(NOTIFICATION_TYPE_EVENT.CALL_CHANGED).toBe('CALL_CHANGED');
  });

  it('renders from ids only; a payload without the identifier gives the generic text', () => {
    const t = (key: string, values?: Record<string, string | number>) => `${key}${values ? JSON.stringify(values) : ''}`;
    expect(renderNotification('CALL_CHANGED', { topicIdentifier: 'HORIZON-X' }, t)).toEqual({
      title: 'callChangedTitle',
      description: 'callChangedDesc{"topicIdentifier":"HORIZON-X"}',
      icon: 'warning',
    });
    expect(renderNotification('CALL_CHANGED', {}, t).title).toBe('genericTitle');
  });
});
