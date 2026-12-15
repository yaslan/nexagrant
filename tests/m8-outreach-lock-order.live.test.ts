import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { createDbClient, withTenantOn, type TenantTx } from '@/lib/db';
import { markOutreachStepSent } from '@/modules/m8/server/outreach-sent';
import { runTenantOutreachSteps, startOutreachSeries } from '@/modules/m8/server/outreach-schedule';
import { declineInvitedSeat } from '@/modules/m8/server/seat-transitions';
import { envValue } from './helpers/dotenv';
import { backendPid, waitForLockWaitOrSettle } from './helpers/lock-wait';
import { requireId } from './helpers/teardown-guard';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-553 B1/B2: one lock order for every writer of OutreachStep — the seat first, then the series'
 * steps by ascending id (outreach-schedule.ts). Found by the NG-553 review (crw-gnd): the mark locked
 * the series by id while the m8-outreach-steps job wrote the rows in its plan's order, and Postgres
 * killed one of the two with 40P01.
 *
 * The series has three rows, by ascending id: LO (day 14, the close step, PENDING and due), D (day 5,
 * DRAFTED) and HI (day 10, a reminder, PENDING and due). The job's plan for it is "cancel HI as MISSED,
 * then close LO": HI before LO, whatever order the rows were read in.
 *
 * A third connection C holds HI. The job (A) starts and waits; then the other writer (B) starts and
 * waits; then C commits. Without the fix A waits on HI holding nothing, B takes LO and queues on HI
 * behind A; C commits, A gets HI and asks for LO, which B holds: deadlock. With the fix A locks the
 * whole series by id before it writes, so it holds LO before it waits on HI, B queues on LO, and both
 * finish one after the other.
 *
 * Every step waits for the previous backend to be seen in pg_stat_activity with
 * wait_event_type = 'Lock' (tests/helpers/lock-wait.ts); there is no fixed sleep.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'm8-outreach-lock-order.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng553-lock-${Date.now().toString(36)}`;
const TX = { timeout: 30_000 };
/** Every fixture step is due long before the run's `now`. */
const DUE = new Date('2026-11-01T09:00:00Z');

let rls: PrismaClient | undefined;
let admin: PrismaClient | undefined;
const tenants: string[] = [];
const users: string[] = [];

interface Fixture {
  tenantId: string;
  userId: string;
  opportunityId: string;
  seatId: string;
  lo: string;
  drafted: string;
  hi: string;
}

/**
 * `heap`: the physical order of the three rows (ctid), which is the order a plain UPDATE of the seat's
 * steps visits them in. `id` = LO, D, HI; `reverse` = HI, D, LO. Checked, not assumed.
 */
async function makeSeries(key: string, heap: 'id' | 'reverse' = 'id'): Promise<Fixture> {
  const org = `ORG-${RUN}-${key}`;
  const seriesId = `SER-${RUN}-${key}`;
  const t = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(t.id);
  const user = await admin!.user.create({ data: { email: `${RUN}-${key}@example.test` }, select: { id: true } });
  users.push(user.id);
  await admin!.membership.create({ data: { tenantId: t.id, userId: user.id, role: 'TENANT_OWNER' } });
  const ws = await admin!.workspace.create({ data: { tenantId: t.id, name: `${RUN} ${key}`, slug: `${RUN}-${key}` }, select: { id: true } });
  const opp = await admin!.opportunity.create({ data: { tenantId: t.id, workspaceId: ws.id, title: `${RUN} ${key}` }, select: { id: true } });
  const seat = await admin!.consortiumSeat.create({
    data: { tenantId: t.id, opportunityId: opp.id, roleKey: 'research', required: true, status: 'INVITED', organizationId: org },
    select: { id: true },
  });
  // The rows are inserted with their final values and explicit ids (`…-1` < `…-2` < `…-3`), in the
  // wanted physical order: no later UPDATE moves them. Rows inserted one after the other on a page
  // take increasing positions; when they do not (a page fills up, Postgres picks an earlier page with
  // free space), the attempt is deleted and inserted again under new ids. Rewriting the rows with
  // UPDATEs instead could cycle: a page reuses its freed slots lowest first.
  const roles = { lo: { day: 14, status: 'PENDING' as const }, drafted: { day: 5, status: 'DRAFTED' as const }, hi: { day: 10, status: 'PENDING' as const } };
  for (let attempt = 0; attempt < 10; attempt++) {
    const id = { lo: `STP-${RUN}-${key}-${attempt}-1`, drafted: `STP-${RUN}-${key}-${attempt}-2`, hi: `STP-${RUN}-${key}-${attempt}-3` };
    const order = heap === 'id' ? (['lo', 'drafted', 'hi'] as const) : (['hi', 'drafted', 'lo'] as const);
    for (const role of order) {
      await admin!.outreachStep.create({
        data: { id: id[role], tenantId: t.id, seatId: seat.id, organizationId: org, seriesId, dueAt: DUE, ...roles[role] },
      });
    }
    const physical = await admin!.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "OutreachStep" WHERE "seriesId" = ${seriesId} ORDER BY ctid`;
    const byId = await admin!.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "OutreachStep" WHERE "seriesId" = ${seriesId} ORDER BY "id"`;
    const expected = order.map((role) => id[role]).join();
    if (byId.map((r) => r.id).join() !== [id.lo, id.drafted, id.hi].join()) throw new Error('fixture: id order is not LO, D, HI');
    if (physical.map((r) => r.id).join() === expected) {
      return { tenantId: t.id, userId: user.id, opportunityId: opp.id, seatId: seat.id, lo: id.lo, drafted: id.drafted, hi: id.hi };
    }
    for (const role of order) await admin!.outreachStep.delete({ where: { id: id[role] } });
  }
  throw new Error(`fixture: heap order is not "${heap}" after 10 attempts`);
}

/** Connection C: an open transaction that holds the row lock on `stepId` until `release()`. */
async function holdRow(stepId: string): Promise<{ release: () => void; done: Promise<unknown> }> {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let locked!: () => void;
  const lockedP = new Promise<void>((r) => (locked = r));
  const done = admin!.$transaction(async (tx) => {
    // A write that changes nothing (doneAt is null on every fixture row) but holds the row lock.
    await tx.outreachStep.update({ where: { id: stepId }, data: { doneAt: null } });
    locked();
    await gate;
  }, TX);
  await Promise.race([lockedP, done]);
  return { release, done };
}

function outcome(s: PromiseSettledResult<unknown>): string {
  if (s.status === 'fulfilled') return 'ok';
  const reason: unknown = s.reason;
  return reason instanceof Error ? reason.message : String(reason);
}

/**
 * C holds `held`; the job (A) starts and waits; `other` (B) starts and waits; C commits. Returns both
 * answers. Both must have been seen waiting on a lock: the interleaving is the one described above.
 */
async function jobAgainst<T>(f: Fixture, held: 'lo' | 'hi', other: (tx: TenantTx) => Promise<T>) {
  const hold = await holdRow(held === 'lo' ? f.lo : f.hi);
  let aPid: number | undefined;
  const jobP = withTenantOn(rls!, f.tenantId, async (tx) => {
    aPid = await backendPid(tx);
    return runTenantOutreachSteps(tx, { tenantId: f.tenantId, now: new Date(), autoSend: false });
  }, TX);
  const aBefore = await waitForLockWaitOrSettle(admin!, () => aPid, jobP);

  let bPid: number | undefined;
  const otherP = withTenantOn(rls!, f.tenantId, async (tx) => {
    bPid = await backendPid(tx);
    return other(tx);
  }, TX);
  const bBefore = await waitForLockWaitOrSettle(admin!, () => bPid, otherP);

  hold.release();
  await hold.done;
  const [job, res] = await Promise.allSettled([jobP, otherP]);
  return { aBefore, bBefore, job, res };
}

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) return;
  rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  await rls.$connect();
  await assertRlsSubjectRole(rls, SUITE);
});

afterAll(async () => {
  if (!admin) return;
  for (const id of tenants) await admin.tenant.delete({ where: { id } }).catch(() => undefined);
  await admin.user.deleteMany({ where: { id: { in: users } } }).catch(() => undefined);
  await admin.auditEvent.deleteMany({ where: { tenantId: { in: tenants } } }).catch(() => undefined);
  await admin.$disconnect();
  await rls?.$disconnect();
});

async function rows(f: Fixture) {
  const all = await admin!.outreachStep.findMany({
    where: { id: { in: [f.lo, f.drafted, f.hi] } },
    select: { id: true, status: true, outcome: true },
  });
  const by = new Map(all.map((r) => [r.id, { status: r.status, outcome: r.outcome }]));
  return { lo: by.get(f.lo), drafted: by.get(f.drafted), hi: by.get(f.hi) };
}

describe('OutreachStep lock order: job against the other writers (NG-553 B1/B2)', () => {
  test('job closing a series while "Gönderdim" marks its draft: no deadlock, the mark is refused', async () => {
    const f = await makeSeries('mark');
    const r = await jobAgainst(f, 'hi', (tx) =>
      markOutreachStepSent(tx, { tenantId: f.tenantId, stepId: f.drafted, actorId: f.userId, now: new Date() }),
    );
    expect([outcome(r.job), outcome(r.res)]).toEqual(['ok', 'ok']);
    expect([r.aBefore, r.bBefore]).toEqual(['lock_wait', 'lock_wait']);
    expect(r.job.status === 'fulfilled' && r.job.value).toEqual({ drafted: 0, sent: 0, closed: 1, cancelled: 1 });
    expect(r.res.status === 'fulfilled' && r.res.value).toBe('not_markable');
    expect(await rows(f)).toEqual({
      lo: { status: 'DONE', outcome: 'NO_RESPONSE' },
      drafted: { status: 'DRAFTED', outcome: null },
      hi: { status: 'CANCELLED', outcome: 'MISSED' },
    });
  });

  /*
   * Two interleavings per seat path:
   * - `job order`: C holds HI, rows in id order on disk. Without the job's lock the job takes HI and
   *   then waits for LO, which the seat path took first (B1, the job's half).
   * - `seat order`: C holds LO, rows in reverse order on disk. The job waits on LO holding nothing;
   *   without the seat path's lock its UPDATE takes HI (first on disk) and waits for LO behind the job,
   *   which then wants HI (B2, the seat path's half).
   */
  const scenarios = [
    { name: 'job order', held: 'hi', heap: 'id' },
    { name: 'seat order', held: 'lo', heap: 'reverse' },
  ] as const;

  test.each(scenarios)('job closing a series while the seat is declined (stopOutreachForSeat), $name: no deadlock', async ({ name, held, heap }) => {
    const f = await makeSeries(`decline-${heap}`, heap);
    const r = await jobAgainst(f, held, (tx) =>
      declineInvitedSeat(tx, { tenantId: f.tenantId, seatId: f.seatId, opportunityId: f.opportunityId, now: new Date() }),
    );
    expect([name, outcome(r.job), outcome(r.res)]).toEqual([name, 'ok', 'ok']);
    expect([r.aBefore, r.bBefore]).toEqual(['lock_wait', 'lock_wait']);
    expect(r.res.status === 'fulfilled' && r.res.value).toBe('declined');
    const seat = await admin!.consortiumSeat.findUnique({ where: { id: f.seatId }, select: { status: true } });
    expect(seat).toEqual({ status: 'DECLINED' });
  });

  // The invite path (inviteSeatCandidate): the seat UPDATE, then startOutreachSeries for another
  // organisation, which supersedes the old series. The seat write is done here directly, as the
  // invite does it, so the test needs no candidate list.
  test.each(scenarios)('job closing a series while another organisation is invited (startOutreachSeries), $name: no deadlock', async ({ name, held, heap }) => {
    const f = await makeSeries(`reinvite-${heap}`, heap);
    const next = `ORG-${RUN}-next-${heap}`;
    const r = await jobAgainst(f, held, async (tx) => {
      await tx.consortiumSeat.updateMany({ where: { id: requireId(f.seatId, 'seat'), tenantId: requireId(f.tenantId, 'tenant') }, data: { organizationId: next, status: 'INVITED' } });
      return startOutreachSeries(tx, { tenantId: f.tenantId, seatId: f.seatId, organizationId: next, now: new Date() });
    });
    expect([name, outcome(r.job), outcome(r.res)]).toEqual([name, 'ok', 'ok']);
    expect([r.aBefore, r.bBefore]).toEqual(['lock_wait', 'lock_wait']);
    expect(await admin!.outreachStep.count({ where: { seatId: f.seatId, organizationId: next, status: 'PENDING' } })).toBe(4);
  });
});
