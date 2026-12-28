/**
 * NG-644 B-1 — against a real database: the first K1 run after the Brussels close-hour fix.
 *
 * The topics are stored the way the old code left them (`<day>T17:00:00.000Z`, tagged Brussels),
 * each with an ACTIVE opportunity linked by identifier. The real `syncK1Topics` then runs on SEDIA
 * payloads normalized by the real `SediaAdapter.normalizeResult`:
 *   A  summer, day-only: old 17:00 UTC → 17:00 Brussels (15:00 UTC). Must be no change.
 *   C  winter, day-only: old 17:00 UTC → 17:00 Brussels (16:00 UTC). Must be no change.
 *   B  control, summer: old 17:00 UTC → a real 12:00 Brussels. Must be one change, opportunity flagged.
 * The payloads are synthetic but use the SEDIA `budgetOverview` shape the adapter parses.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbClient } from '@/lib/db';
import { SediaAdapter } from '@/lib/adapters/sedia';
import { adapterOk, type BaseTopic } from '@/lib/adapters/schemas/common';
import { syncK1Topics } from '@/lib/jobs/tasks/k1-daily-calls';
import { suiteHasDatabase } from './helpers/database-availability';
import { presentIds, requireId } from './helpers/teardown-guard';

const SUITE = 'ng644-legacy-close-hour.live';
const HAS_DB = await suiteHasDatabase(SUITE);
const admin = HAS_DB ? createDbClient(process.env.DATABASE_URL ?? '') : undefined;

/** The owner-role client for fixtures and read-backs; only called inside the HAS_DB suite. */
function adminDb(): NonNullable<typeof admin> {
  if (!admin) throw new Error('ng644 live suite: no database client');
  return admin;
}

const RUN = `ng644-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
const ID = { A: `${RUN}-A`, B: `${RUN}-B`, C: `${RUN}-C` } as const;
const OLD_17_UTC = (day: string) => [{ stage: 1, at: `${day}T17:00:00.000Z`, tz: 'Europe/Brussels' }];

/** A SEDIA search item with one day-only (or timed) deadline, shaped like the real payload. */
function sediaItem(identifier: string, dateText: string) {
  return {
    metadata: {
      identifier: [identifier],
      title: [`Title ${identifier}`],
      status: ['31094502'],
      callIdentifier: [identifier],
      callTitle: ['Measurement call'],
      budgetOverview: [
        JSON.stringify({
          budgetTopicActionMap: {
            ACTION: [{ deadlineDates: [dateText], budgetYearMap: { '2027': 1000000 } }],
          },
        }),
      ],
    },
  };
}

const adapter = new SediaAdapter();
const topicFrom = (identifier: string, dateText: string) =>
  adapter.normalizeResult(sediaItem(identifier, dateText), new Date('2026-12-28T02:00:00Z'));

/** The first run: the topics as the NEW code writes them (fixed deadlines). */
const firstRun = (): Array<ReturnType<typeof topicFrom>> => [
  topicFrom(ID.A, '2027-06-15T00:00:00.000+0000'),
  topicFrom(ID.B, '2027-06-15T00:00:00.000+0000'),
  topicFrom(ID.C, '2027-01-20T00:00:00.000+0000'),
];

/** The run after the fix on existing data: A and C unchanged, B has a real new hour (12:00 Brussels). */
const fixRun = (): Array<ReturnType<typeof topicFrom>> => [
  topicFrom(ID.A, '2027-06-15T00:00:00.000+0000'),
  topicFrom(ID.B, '2027-06-15T12:00:00.000+0000'),
  topicFrom(ID.C, '2027-01-20T00:00:00.000+0000'),
];

const syncAs = (topics: Array<ReturnType<typeof topicFrom>>) =>
  syncK1Topics([adapterOk<BaseTopic>('sedia', topics as unknown as BaseTopic[])]);

describe.skipIf(!HAS_DB)('NG-644 B-1: the first K1 run after the fix (live, real syncK1Topics)', () => {
  const tenantId = `${RUN}-t`;
  let ownerId = '';
  let workspaceId = '';
  const oppIds: Record<'A' | 'B' | 'C', string> = { A: '', B: '', C: '' };

  beforeAll(async () => {
    const db = adminDb();
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId.toLowerCase(), country: 'TR' } });
    const user = await db.user.create({ data: { email: `${tenantId.toLowerCase()}@measure.test`, name: RUN } });
    ownerId = user.id;
    await db.membership.create({ data: { tenantId, userId: ownerId, role: 'TENANT_OWNER' } });
    const ws = await db.workspace.create({ data: { tenantId, name: RUN, slug: `${tenantId.toLowerCase()}-ws` } });
    workspaceId = ws.id;

    // 1. The sync creates the topics with the fixed deadlines (a new topic has no earlier value).
    await syncAs(firstRun());
    // 2. Put back what the OLD code stored: 17:00 UTC on the same day, tagged Brussels.
    await db.topic.update({ where: { identifier: ID.A }, data: { deadlines: OLD_17_UTC('2027-06-15') } });
    await db.topic.update({ where: { identifier: ID.B }, data: { deadlines: OLD_17_UTC('2027-06-15') } });
    await db.topic.update({ where: { identifier: ID.C }, data: { deadlines: OLD_17_UTC('2027-01-20') } });
    // 3. One ACTIVE opportunity per topic, linked by identifier, owned by a live member.
    for (const key of ['A', 'B', 'C'] as const) {
      const opp = await db.opportunity.create({
        data: { tenantId, workspaceId, topicId: ID[key], title: `${RUN}-${key}`, ownerId, status: 'ACTIVE', stage: 'G2' },
      });
      oppIds[key] = opp.id;
    }
  });

  afterAll(async () => {
    if (!admin) return;
    await admin.notification.deleteMany({ where: { tenantId } });
    await admin.opportunity.deleteMany({ where: { tenantId } });
    await admin.workspace.deleteMany({ where: { tenantId } });
    await admin.topic.deleteMany({ where: { identifier: { in: presentIds(Object.values(ID)) } } });
    await admin.membership.deleteMany({ where: { tenantId } });
    await admin.tenant.deleteMany({ where: { id: tenantId } });
    await admin.user.deleteMany({ where: { id: requireId(ownerId, 'ownerId') } });
    await admin.$disconnect();
  });

  it('the old 17:00 UTC rows are the starting state (control: they really hold 17:00Z)', async () => {
    const rows = await adminDb().topic.findMany({
      where: { identifier: { in: Object.values(ID) } },
      select: { identifier: true, deadlines: true, changeLog: true },
    });
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(JSON.stringify(r.deadlines)).toContain('T17:00:00.000Z');
  });

  it('the first run after the fix records no change for the day-only calls and one for the real hour change', async () => {
    const out = await syncAs(fixRun());
    console.log('[ng644 B-1] first run after fix, callChanges =', JSON.stringify(out.callChanges));

    const db = adminDb();
    const topics = await db.topic.findMany({
      where: { identifier: { in: Object.values(ID) } },
      select: { identifier: true, deadlines: true, nextDeadlineAt: true, changeLog: true },
    });
    const byId = new Map(topics.map((t) => [t.identifier, t]));

    // The topic rows carry the new value (the write is not blocked).
    expect(byId.get(ID.A)?.nextDeadlineAt?.toISOString()).toBe('2027-06-15T15:00:00.000Z');
    expect(byId.get(ID.C)?.nextDeadlineAt?.toISOString()).toBe('2027-01-20T16:00:00.000Z');
    expect(byId.get(ID.B)?.nextDeadlineAt?.toISOString()).toBe('2027-06-15T10:00:00.000Z');

    // A and C: no change record. B: exactly one, naming the deadline.
    expect(Array.isArray(byId.get(ID.A)?.changeLog) ? byId.get(ID.A)?.changeLog : []).toEqual([]);
    expect(Array.isArray(byId.get(ID.C)?.changeLog) ? byId.get(ID.C)?.changeLog : []).toEqual([]);
    expect(Array.isArray(byId.get(ID.B)?.changeLog) ? byId.get(ID.B)?.changeLog : []).toHaveLength(1);

    const opps = await db.opportunity.findMany({
      where: { tenantId },
      select: { id: true, topicId: true, g0ReapprovalRequiredAt: true },
    });
    const flagged = (key: 'A' | 'B' | 'C') => opps.find((o) => o.id === oppIds[key])?.g0ReapprovalRequiredAt != null;
    expect(flagged('A')).toBe(false);
    expect(flagged('C')).toBe(false);
    expect(flagged('B')).toBe(true);

    const notifications = await db.notification.count({ where: { tenantId, type: 'CALL_CHANGED' } });
    console.log('[ng644 B-1] CALL_CHANGED notifications for tenant =', notifications);
    expect(notifications).toBe(1);
  });

  it('a repeat run changes nothing further (no second record, no second notification)', async () => {
    const out = await syncAs(fixRun());
    console.log('[ng644 B-1] repeat run, callChanges =', JSON.stringify(out.callChanges));
    const db = adminDb();
    const logs = await db.topic.findMany({
      where: { identifier: { in: Object.values(ID) } },
      select: { identifier: true, changeLog: true },
    });
    const sizes = Object.fromEntries(logs.map((t) => [t.identifier, Array.isArray(t.changeLog) ? t.changeLog.length : 0]));
    expect(sizes[ID.A]).toBe(0);
    expect(sizes[ID.C]).toBe(0);
    expect(sizes[ID.B]).toBe(1);
    const notifications = await db.notification.count({ where: { tenantId, type: 'CALL_CHANGED' } });
    expect(notifications).toBe(1);
  });
});
