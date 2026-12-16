import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

/**
 * NG-48 (BE-07, spec §17.3) — real Postgres, the `fabrika_app` role (NOBYPASSRLS).
 *
 * A changed call is written to `Topic.changeLog` (JSONB, with `at` + `tz`), then the fan-out runs
 * as fabrika_app: each tenant's linked opportunities (by Topic.id or by identifier) get the G0
 * re-approval flag and their owner a CALL_CHANGED notification. A rerun of the same change writes
 * no second notification, and tenant B never sees tenant A's opportunity. Fixtures and read-backs
 * go through the owner role; the run is limited to this file's tenants (`tenantIds`).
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
  planTopicChange,
  propagateCallChanges,
  readChangeLog,
  toCallChangeEntries,
  writeTopicWithChange,
  type TopicChangeEvent,
} from '@/lib/calls/call-changes';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

const admin = createDbClient(OWNER_URL ?? 'postgresql://fabrika:fabrika@localhost:5432/fabrika');
const SUITE = 'call-changes live test';

const HAS_DB =
  requireRlsTestUrl(RLS_URL, SUITE) !== undefined &&
  (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));
if (RLS_URL && !HAS_DB) skipOrFailInCi(SUITE, 'Postgres is unreachable (`docker compose up -d`)');
if (HAS_DB) await assertRlsSubjectRole(prisma, SUITE);

const RUN = `ng48-${Math.random().toString(36).slice(2, 10)}`;
const IDENT = `${RUN.toUpperCase()}-TOPIC-01`;
const NOW = new Date('2026-11-30T10:00:00.000Z');
const DEADLINE = { stage: 1, at: '2027-02-17T16:00:00.000Z', tz: 'Europe/Brussels' };

const fx: {
  tenantA?: string;
  tenantB?: string;
  programme?: string;
  call?: string;
  topic?: string;
  users: Record<string, string>;
  opps: Record<string, string>;
  event?: TopicChangeEvent;
} = { users: {}, opps: {} };

const tenants = () => presentIds([fx.tenantA, fx.tenantB]);
const run = () => {
  const event = fx.event;
  if (!event) throw new Error('no change event');
  return propagateCallChanges([event], { now: NOW, tenantIds: tenants() });
};
const notifications = () =>
  admin.notification.findMany({
    where: { tenantId: { in: tenants() }, type: 'CALL_CHANGED' },
    select: { tenantId: true, userId: true, payload: true, dedupeKey: true },
    orderBy: { dedupeKey: 'asc' },
  });
const flags = () =>
  admin.opportunity.findMany({
    where: { tenantId: { in: tenants() } },
    select: { id: true, g0ReapprovalRequiredAt: true, g0ReapprovalChangeId: true },
  });

describe.skipIf(!HAS_DB)('call change → linked opportunities back to G0 (live, fabrika_app)', () => {
  beforeAll(async () => {
    const a = await admin.tenant.create({ data: { name: `${RUN} a`, slug: `${RUN}-a`, country: 'TR' } });
    const b = await admin.tenant.create({ data: { name: `${RUN} b`, slug: `${RUN}-b`, country: 'TR' } });
    fx.tenantA = a.id;
    fx.tenantB = b.id;
    for (const who of ['owner', 'member', 'ownerB']) {
      const u = await admin.user.create({ data: { email: `${who}@${RUN}.test`, name: `${RUN} ${who}` } });
      fx.users[who] = u.id;
    }
    const u = (w: string) => requireId(fx.users[w], w);
    await admin.membership.createMany({
      data: [
        { tenantId: a.id, userId: u('owner'), role: 'TENANT_OWNER' },
        { tenantId: a.id, userId: u('member'), role: 'MEMBER' },
        { tenantId: b.id, userId: u('ownerB'), role: 'TENANT_OWNER' },
      ],
    });
    const wsA = await admin.workspace.create({ data: { tenantId: a.id, name: `${RUN} wa`, slug: `${RUN}-wa` } });
    const wsB = await admin.workspace.create({ data: { tenantId: b.id, name: `${RUN} wb`, slug: `${RUN}-wb` } });

    const programme = await admin.programme.create({ data: { id: `${RUN}-P`, name: RUN, sourceKey: RUN } });
    fx.programme = programme.id;
    const call = await admin.call.create({ data: { programmeId: programme.id, callIdentifier: `${RUN}-CALL`, title: RUN } });
    fx.call = call.id;
    const topic = await admin.topic.create({
      data: {
        callId: call.id,
        identifier: IDENT,
        title: 'Before',
        status: 'OPEN',
        deadlines: [DEADLINE],
        budgetPerProjectCents: 500_000_000n,
      },
    });
    fx.topic = topic.id;

    const opp = (tenantId: string, workspaceId: string, topicId: string, ownerId: string | null, status = 'ACTIVE' as const) =>
      admin.opportunity.create({ data: { tenantId, workspaceId, topicId, title: RUN, ownerId, status, stage: 'G2' } });
    fx.opps.byId = (await opp(a.id, wsA.id, topic.id, u('member'))).id;
    fx.opps.byIdent = (await opp(a.id, wsA.id, IDENT, null)).id; // no owner → TENANT_OWNER
    fx.opps.other = (await opp(a.id, wsA.id, 'SOME-OTHER-TOPIC', u('member'))).id;
    fx.opps.inB = (await opp(b.id, wsB.id, IDENT, u('ownerB'))).id;
  });

  afterAll(async () => {
    await admin.notification.deleteMany({ where: { tenantId: { in: presentIds([fx.tenantA, fx.tenantB]) } } });
    await admin.opportunity.deleteMany({ where: { tenantId: { in: presentIds([fx.tenantA, fx.tenantB]) } } });
    await admin.workspace.deleteMany({ where: { tenantId: { in: presentIds([fx.tenantA, fx.tenantB]) } } });
    if (fx.topic) await admin.topic.delete({ where: { id: fx.topic } });
    if (fx.call) await admin.call.delete({ where: { id: fx.call } });
    if (fx.programme) await admin.programme.delete({ where: { id: fx.programme } });
    for (const id of tenants()) await admin.tenant.delete({ where: { id } });
    for (const id of presentIds(Object.values(fx.users))) await admin.user.delete({ where: { id } });
    await admin.$disconnect();
  });

  test('an unchanged sync writes no record and no event', async () => {
    const existing = await admin.topic.findUniqueOrThrow({ where: { identifier: IDENT }, select: TOPIC_CHANGE_SELECT });
    const plan = planTopicChange(existing, {
      title: 'Before',
      status: 'OPEN',
      deadlines: [DEADLINE],
      budgetPerProjectCents: 500_000_000n,
    }, { actor: 'sync:sedia', now: NOW });
    expect(plan).toEqual({ entry: null, event: null });
  });

  test('a moved deadline is stored in Topic.changeLog with at + tz', async () => {
    const existing = await admin.topic.findUniqueOrThrow({ where: { identifier: IDENT }, select: TOPIC_CHANGE_SELECT });
    const moved = [{ ...DEADLINE, at: '2027-03-03T16:00:00.000Z' }];
    const plan = planTopicChange(existing, { deadlines: moved, status: 'OPEN' }, { actor: 'sync:sedia', now: NOW });
    await writeTopicWithChange(
      admin,
      admin.topic.update({ where: { id: existing.id }, data: { deadlines: moved } }),
      existing.id,
      plan.entry
    );
    fx.event = plan.event ?? undefined;

    const stored = await admin.topic.findUniqueOrThrow({ where: { id: existing.id }, select: { changeLog: true } });
    const [entry] = readChangeLog(stored.changeLog);
    expect(entry).toMatchObject({ at: NOW.toISOString(), tz: 'Europe/Brussels', actor: 'sync:sedia' });
    expect(entry?.fields.map((f) => f.field)).toEqual(['deadlines']);
    expect(toCallChangeEntries(stored.changeLog)[0]).toMatchObject({ tz: 'Europe/Brussels', change: 'deadlines' });
    expect(fx.event).toMatchObject({ topicId: existing.id, identifier: IDENT, fields: ['deadlines'] });
  });

  test('linked opportunities in every tenant are flagged and warned; the other call is not', async () => {
    const r = await run();
    expect(r).toMatchObject({ tenants: 2, tenantsFailed: 0, opportunitiesFlagged: 3, errors: [] });

    const changeId = requireId(fx.event?.changeId, 'changeId');
    const byId = new Map((await flags()).map((o) => [o.id, o]));
    for (const k of ['byId', 'byIdent', 'inB']) {
      expect(byId.get(requireId(fx.opps[k], k))).toMatchObject({ g0ReapprovalRequiredAt: NOW, g0ReapprovalChangeId: changeId });
    }
    expect(byId.get(requireId(fx.opps.other, 'other'))).toMatchObject({ g0ReapprovalRequiredAt: null, g0ReapprovalChangeId: null });

    const got = (await notifications()).map((n) => ({ tenantId: n.tenantId, userId: n.userId, dedupeKey: n.dedupeKey }));
    expect(got).toEqual(
      expect.arrayContaining([
        { tenantId: fx.tenantA, userId: fx.users.member, dedupeKey: callChangedDedupeKey(requireId(fx.opps.byId, 'byId'), changeId) },
        { tenantId: fx.tenantA, userId: fx.users.owner, dedupeKey: callChangedDedupeKey(requireId(fx.opps.byIdent, 'byIdent'), changeId) },
        { tenantId: fx.tenantB, userId: fx.users.ownerB, dedupeKey: callChangedDedupeKey(requireId(fx.opps.inB, 'inB'), changeId) },
      ])
    );
    expect(got).toHaveLength(3);
  });

  test('payload carries ids and field codes only', async () => {
    const changeId = requireId(fx.event?.changeId, 'changeId');
    const row = (await notifications()).find((n) => n.userId === fx.users.member);
    expect(row?.payload).toEqual({ opportunityId: fx.opps.byId, topicIdentifier: IDENT, changeId, fields: 'deadlines' });
  });

  test('a rerun of the same change writes no second notification', async () => {
    const before = await notifications();
    const r = await run();
    expect(r.notificationsDispatched).toBe(0);
    expect(await notifications()).toEqual(before);
  });

  test("tenant B's owner sees only tenant B's opportunity", async () => {
    const theirs = (await notifications()).filter((n) => n.userId === fx.users.ownerB);
    expect(theirs.map((n) => (n.payload as { opportunityId?: string }).opportunityId)).toEqual([fx.opps.inB]);
    expect(theirs.every((n) => n.tenantId === fx.tenantB)).toBe(true);
  });
});
