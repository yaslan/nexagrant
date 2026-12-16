import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

/**
 * NG-417 (PR #490 review K3-3 / K3-4 / K3-5) — real Postgres; the fan-out runs as `fabrika_app`
 * (NOBYPASSRLS), fixtures and the sync's topic writes go through the owner role, as the jobs do.
 *
 *   K3-3  The fan-out of a change dies after the topic was written. The next sync sees no new
 *         difference, yet re-derives the change from Topic.changeLog: the opportunity goes back to
 *         G0 and its owner is warned exactly once, also after a third run. An opportunity whose G0
 *         was re-approved after the change is not sent back again.
 *   K3-4  An opportunity holding the portal identifier in lower case is reached by the fan-out,
 *         and the pipeline stores the topic's own spelling.
 *   K3-5  Two syncs append to the same topic's log at once: both entries stay.
 *
 * The run is limited to this file's tenant (`tenantIds`); the replay reads every topic, so other
 * suites' topics may be carried too, but they match no opportunity of this tenant.
 */
const { rlsUrl: RLS_URL, ownerUrl: OWNER_URL } = await vi.hoisted(async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const path = resolve(process.cwd(), '.env');
  const read = (key: string): string | undefined => {
    if (!existsSync(path)) return undefined;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const t = line.trim();
      const i = t.indexOf('=');
      if (i > 0 && t.slice(0, i) === key) {
        const v = t.slice(i + 1).replace(/^["']|["']$/g, '');
        return v || undefined;
      }
    }
    return undefined;
  };
  const ownerUrl = process.env.DATABASE_URL ?? read('DATABASE_URL');
  const rlsUrl = process.env.DATABASE_URL_RLS_TEST ?? read('DATABASE_URL_RLS_TEST');
  if (rlsUrl) process.env.DATABASE_URL = rlsUrl;
  return { rlsUrl, ownerUrl };
});

import { createDbClient, prisma } from '@/lib/db';
import {
  TOPIC_CHANGE_SELECT,
  callChangedDedupeKey,
  carryCallChanges,
  planTopicChange,
  propagateCallChanges,
  readChangeLog,
  writeTopicWithChange,
  type TopicChangeEvent,
} from '@/lib/calls/call-changes';
import { canonicalTopicRef, findTopicByRef } from '@/lib/calls/topic-ref';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

const OWNER = OWNER_URL ?? 'postgresql://fabrika:fabrika@localhost:5432/fabrika';
const admin = createDbClient(OWNER);
// A second owner connection: the two "syncs" of the K3-5 race must not share one.
const admin2 = createDbClient(OWNER);
// Holds the row lock that lines the two writers up (K3-5).
const locker = createDbClient(OWNER);
const SUITE = 'call-changes replay live test';

const HAS_DB =
  requireRlsTestUrl(RLS_URL, SUITE) !== undefined &&
  (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));
if (RLS_URL && !HAS_DB) skipOrFailInCi(SUITE, 'Postgres is unreachable (`docker compose up -d`)');
if (HAS_DB) await assertRlsSubjectRole(prisma, SUITE);

const RUN = `ng417-${Math.random().toString(36).slice(2, 10)}`;
const IDENT = `${RUN.toUpperCase()}-TOPIC-01`;
const RACE_IDENT = `${RUN.toUpperCase()}-TOPIC-RACE`;
const ALERT_SOURCE = `${RUN}_sync`;
const DEADLINE = { stage: 1, at: '2027-02-17T16:00:00.000Z', tz: 'Europe/Brussels' };
const MOVED = [{ ...DEADLINE, at: '2027-03-03T16:00:00.000Z' }];

const fx: {
  tenant?: string;
  owner?: string;
  workspace?: string;
  programme?: string;
  call?: string;
  topic?: string;
  raceTopic?: string;
  opps: Record<string, string>;
  changeId?: string;
} = { opps: {} };

const tenants = () => presentIds([fx.tenant]);
const fanout = (events: readonly TopicChangeEvent[]) => propagateCallChanges(events, { tenantIds: tenants() });
const notifications = () =>
  admin.notification.findMany({
    where: { tenantId: { in: tenants() }, type: 'CALL_CHANGED' },
    select: { userId: true, dedupeKey: true },
    orderBy: { dedupeKey: 'asc' },
  });
const flag = async (key: string) =>
  admin.opportunity.findUniqueOrThrow({
    where: { id: requireId(fx.opps[key], key) },
    select: { g0ReapprovalRequiredAt: true, g0ReapprovalChangeId: true },
  });

describe.skipIf(!HAS_DB)('NG-417: call change replay, identifier case, atomic log append (live)', () => {
  beforeAll(async () => {
    const t = await admin.tenant.create({ data: { name: `${RUN} t`, slug: `${RUN}-t`, country: 'TR' } });
    fx.tenant = t.id;
    const u = await admin.user.create({ data: { email: `owner@${RUN}.test`, name: `${RUN} owner` } });
    fx.owner = u.id;
    await admin.membership.create({ data: { tenantId: t.id, userId: u.id, role: 'TENANT_OWNER' } });
    const ws = await admin.workspace.create({ data: { tenantId: t.id, name: `${RUN} w`, slug: `${RUN}-w` } });
    fx.workspace = ws.id;

    const programme = await admin.programme.create({ data: { id: `${RUN}-P`, name: RUN, sourceKey: RUN } });
    fx.programme = programme.id;
    const call = await admin.call.create({ data: { programmeId: programme.id, callIdentifier: `${RUN}-CALL`, title: RUN } });
    fx.call = call.id;
    const topic = await admin.topic.create({
      data: { callId: call.id, identifier: IDENT, title: 'Before', status: 'OPEN', deadlines: [DEADLINE] },
    });
    fx.topic = topic.id;
    const race = await admin.topic.create({
      data: { callId: call.id, identifier: RACE_IDENT, title: 'Race', status: 'OPEN', deadlines: [DEADLINE] },
    });
    fx.raceTopic = race.id;

    // Created before the change: the replay guard compares the change time with `createdAt`.
    const old = new Date(Date.now() - 24 * 3_600_000);
    const opp = (topicId: string) =>
      admin.opportunity.create({
        data: { tenantId: t.id, workspaceId: ws.id, topicId, title: RUN, ownerId: u.id, status: 'ACTIVE', stage: 'G2', createdAt: old },
      });
    fx.opps.byId = (await opp(topic.id)).id;
    // K3-4: the portal identifier as a user typed it, in lower case.
    fx.opps.lowerIdent = (await opp(IDENT.toLowerCase())).id;
  });

  afterAll(async () => {
    const ids = tenants();
    await admin.notification.deleteMany({ where: { tenantId: { in: presentIds([fx.tenant]) } } });
    await admin.notificationEmailItem.deleteMany({ where: { tenantId: { in: presentIds([fx.tenant]) } } });
    await admin.gateDecision.deleteMany({ where: { tenantId: { in: presentIds([fx.tenant]) } } });
    await admin.opportunity.deleteMany({ where: { tenantId: { in: presentIds([fx.tenant]) } } });
    await admin.workspace.deleteMany({ where: { tenantId: { in: presentIds([fx.tenant]) } } });
    await admin.membership.deleteMany({ where: { tenantId: { in: presentIds([fx.tenant]) } } });
    await admin.systemAlert.deleteMany({ where: { source: ALERT_SOURCE } });
    for (const id of presentIds([fx.topic, fx.raceTopic])) await admin.topic.delete({ where: { id } });
    if (fx.call) await admin.call.delete({ where: { id: fx.call } });
    if (fx.programme) await admin.programme.delete({ where: { id: fx.programme } });
    for (const id of ids) await admin.tenant.delete({ where: { id } });
    if (fx.owner) await admin.user.delete({ where: { id: fx.owner } });
    await Promise.all([admin.$disconnect(), admin2.$disconnect(), locker.$disconnect()]);
  });

  test('K3-3 run 1: the change is logged, the fan-out dies, nothing reaches the opportunities', async () => {
    const existing = await admin.topic.findUniqueOrThrow({ where: { identifier: IDENT }, select: TOPIC_CHANGE_SELECT });
    const plan = planTopicChange(existing, { deadlines: MOVED }, { actor: 'sync:k1' });
    expect(plan.entry).not.toBeNull();
    await writeTopicWithChange(admin, admin.topic.update({ where: { id: existing.id }, data: { deadlines: MOVED } }), existing.id, plan.entry);
    fx.changeId = requireId(plan.entry?.id, 'changeId');

    const summary = await carryCallChanges(plan.event ? [plan.event] : [], ALERT_SOURCE, async () => {
      throw new Error('fan-out died');
    });
    expect(summary).toMatchObject({ topics: 1, fanoutFailed: true });
    expect(await flag('byId')).toEqual({ g0ReapprovalRequiredAt: null, g0ReapprovalChangeId: null });
    expect(await notifications()).toEqual([]);
  });

  test('K3-3 run 2: no new difference, yet the logged change sends both opportunities back to G0', async () => {
    const existing = await admin.topic.findUniqueOrThrow({ where: { identifier: IDENT }, select: TOPIC_CHANGE_SELECT });
    const plan = planTopicChange(existing, { deadlines: MOVED }, { actor: 'sync:k1' });
    expect(plan).toEqual({ entry: null, event: null });

    const summary = await carryCallChanges([], ALERT_SOURCE, fanout);
    expect(summary).toMatchObject({ topics: 0, fanoutFailed: false, tenantsFailed: 0, opportunitiesFlagged: 2 });
    expect(summary?.replayed).toBeGreaterThanOrEqual(1);

    const changeId = requireId(fx.changeId, 'changeId');
    for (const key of ['byId', 'lowerIdent']) {
      const f = await flag(key);
      expect(f.g0ReapprovalChangeId, key).toBe(changeId);
      expect(f.g0ReapprovalRequiredAt, key).toBeInstanceOf(Date);
    }
    expect(await notifications()).toEqual([
      { userId: fx.owner, dedupeKey: callChangedDedupeKey(requireId(fx.opps.byId, 'byId'), changeId) },
      { userId: fx.owner, dedupeKey: callChangedDedupeKey(requireId(fx.opps.lowerIdent, 'lowerIdent'), changeId) },
    ].sort((a, b) => a.dedupeKey.localeCompare(b.dedupeKey)));
  });

  test('K3-3 run 3: the replay again writes no second notification', async () => {
    const before = await notifications();
    const summary = await carryCallChanges([], ALERT_SOURCE, fanout);
    expect(summary).toMatchObject({ notificationsDispatched: 0, fanoutFailed: false });
    expect(await notifications()).toEqual(before);
    expect(before).toHaveLength(2);
  });

  test('K3-3 run 4: a G0 re-approved after the change is not sent back again', async () => {
    const id = requireId(fx.opps.byId, 'byId');
    const tenantId = requireId(fx.tenant, 'tenant');
    // What evaluateGate does on a G0 pass that is a re-approval (src/lib/gates/evaluate.ts).
    await admin.gateDecision.create({
      data: { tenantId, opportunityId: id, gate: 'G0', passed: true, inputs: {}, ruleVersion: '1.0', decidedBy: 'test' },
    });
    await admin.opportunity.update({ where: { id }, data: { g0ReapprovalRequiredAt: null, g0ReapprovalChangeId: null } });

    await carryCallChanges([], ALERT_SOURCE, fanout);

    expect(await flag('byId')).toEqual({ g0ReapprovalRequiredAt: null, g0ReapprovalChangeId: null });
    expect((await flag('lowerIdent')).g0ReapprovalChangeId).toBe(fx.changeId);
    expect(await notifications()).toHaveLength(2);
  });

  test('K3-4: the pipeline stores the topic\'s own spelling; the lookup finds it in any case', async () => {
    expect(await canonicalTopicRef(prisma, `  ${IDENT.toLowerCase()} `)).toBe(IDENT);
    expect(await canonicalTopicRef(prisma, requireId(fx.topic, 'topic'))).toBe(fx.topic);
    expect(await canonicalTopicRef(prisma, 'NOT-SYNCED-YET ')).toBe('NOT-SYNCED-YET');
    expect(await canonicalTopicRef(prisma, '   ')).toBeNull();
    const row = await findTopicByRef(prisma, IDENT.toLowerCase(), { id: true });
    expect(row?.id).toBe(fx.topic);
  });

  test('K3-5: two syncs appending to the same topic at once both keep their entry', async () => {
    const topicId = requireId(fx.raceTopic, 'raceTopic');
    // Both syncs read the topic before either writes (the K1 / TR agency race).
    const snapshot = await admin.topic.findUniqueOrThrow({ where: { id: topicId }, select: TOPIC_CHANGE_SELECT });
    const k1 = planTopicChange(snapshot, { status: 'CLOSED' }, { actor: 'sync:k1' });
    const tr = planTopicChange(snapshot, { deadlines: MOVED }, { actor: 'sync:tr-agency:istka' });

    // A third session holds the row lock until both writers are queued behind it.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const lockHeld = new Promise<void>((resolveHeld, rejectHeld) => {
      locker
        .$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT "id" FROM "Topic" WHERE "id" = ${topicId} FOR UPDATE`;
            resolveHeld();
            await gate;
          },
          { timeout: 20_000 }
        )
        .catch(rejectHeld);
    });
    await lockHeld;
    const writes = Promise.all([
      writeTopicWithChange(admin, admin.topic.update({ where: { id: topicId }, data: { status: 'CLOSED' } }), topicId, k1.entry),
      writeTopicWithChange(admin2, admin2.topic.update({ where: { id: topicId }, data: { deadlines: MOVED } }), topicId, tr.entry),
    ]);
    await new Promise((r) => setTimeout(r, 750));
    release();
    await writes;

    const stored = await admin.topic.findUniqueOrThrow({ where: { id: topicId }, select: { changeLog: true, status: true } });
    const ids = readChangeLog(stored.changeLog).map((e) => e.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids)).toEqual(new Set([requireId(k1.entry?.id, 'k1'), requireId(tr.entry?.id, 'tr')]));
    expect(stored.status).toBe('CLOSED');
  });

  test('K3-5: the append keeps the newest 50 and leaves other topics alone', async () => {
    const topicId = requireId(fx.raceTopic, 'raceTopic');
    const snapshot = await admin.topic.findUniqueOrThrow({ where: { id: topicId }, select: TOPIC_CHANGE_SELECT });
    const otherBefore = await admin.topic.findUniqueOrThrow({ where: { id: requireId(fx.topic, 'topic') }, select: { changeLog: true } });
    let last = '';
    for (let i = 0; i < 52; i++) {
      const plan = planTopicChange(snapshot, { title: `t${i}` }, { actor: 'sync:k1' });
      await writeTopicWithChange(admin, admin.topic.update({ where: { id: topicId }, data: {} }), topicId, plan.entry);
      last = requireId(plan.entry?.id, 'entry');
    }
    const log = readChangeLog((await admin.topic.findUniqueOrThrow({ where: { id: topicId }, select: { changeLog: true } })).changeLog);
    expect(log).toHaveLength(50);
    expect(log.at(-1)?.id).toBe(last);
    const otherAfter = await admin.topic.findUniqueOrThrow({ where: { id: requireId(fx.topic, 'topic') }, select: { changeLog: true } });
    expect(otherAfter.changeLog).toEqual(otherBefore.changeLog);
  });
});
