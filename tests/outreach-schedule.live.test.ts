// NG-555: the M8 write gate is tested in tests/modules/m8-write-gate.test.ts. The tests below check other rules
// and their tenants have no ModuleState M8 row, so this file lets the write gate through (other exports kept).
vi.mock('@/lib/modules/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/modules/access')>()),
  assertModuleWrite: async () => undefined,
}));

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

/**
 * NG-53 (BE-12, spec §6): the seat-invitation follow-up calendar on a real database.
 *
 * `inviteCandidateToSeat` and `confirmSeatAssignment` are the real server actions; only the
 * session (`requireTenantAction`) is faked. Their transactions, and the job's per-tenant runs, go
 * over `fabrika_app` (NOBYPASSRLS, asserted), so what tenant B cannot see below is the row-level
 * policy's doing, not a fixture's. Fixtures and read-backs use the owner role.
 *
 * `.live`: needs Postgres and `pnpm db:rls-role`. Locally a missing database skips the file; in CI
 * it fails (tests/helpers/live-db-role.ts).
 */

const SUITE = 'outreach-schedule.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng53-${Date.now().toString(36)}`;
const MATCH_BREAKDOWN = { topicExperience: 20, geographicBalance: 15, collabHistory: 10, rivalRisk: 0 };
const DAY = 86_400_000;

const state = vi.hoisted(() => ({
  rls: undefined as PrismaClient | undefined,
  scope: { tenantId: '', userId: '', role: 'TENANT_OWNER', workspaceIds: [] as string[], isPlatformAdmin: false },
}));

vi.mock('@/lib/tenant', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tenant')>();
  return { ...actual, requireTenantAction: async () => state.scope, assertTenantActionWritable: async () => {} };
});
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  const withTenant = (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
    actual.withTenantOn(state.rls!, tenantId, cb);
  return { ...actual, withTenant };
});
vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));

const { createDbClient, withTenantOn } = await import('@/lib/db');
const { outreachAutoSendEnabled } = await import('@/lib/env');
const m8 = await import('@/modules/m8/server/actions');
const { runOutreachSteps } = await import('@/lib/jobs/tasks/m8-outreach-steps');
const { runTenantOutreachSteps } = await import('@/modules/m8/server/outreach-schedule');
type TenantTx = import('@/lib/db').TenantTx;

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
type Fixture = { tenant: string; opp: string; seats: Record<'accept' | 'decline' | 'silent' | 'swap', string> };
const fx: Record<'a' | 'b', Fixture> = {
  a: { tenant: '', opp: '', seats: { accept: '', decline: '', silent: '', swap: '' } },
  b: { tenant: '', opp: '', seats: { accept: '', decline: '', silent: '', swap: '' } },
};
const org = (key: string, n = 1) => `${RUN}-org-${key}-${n}`;

const steps = (seatId: string) =>
  admin!.outreachStep.findMany({
    where: { seatId },
    select: { tenantId: true, organizationId: true, seriesId: true, day: true, dueAt: true, status: true, outcome: true },
    orderBy: [{ createdAt: 'asc' }, { day: 'asc' }],
  });
const runTenant = <T>(tenantId: string, cb: (tx: TenantTx) => Promise<T>) => withTenantOn(state.rls!, tenantId, cb);
const run = (now: Date, extra: { send?: (s: unknown) => Promise<void>; tenantIds?: string[] } = {}) =>
  runOutreachSteps({
    now,
    autoSend: outreachAutoSendEnabled(),
    runTenant,
    tenantIds: extra.tenantIds ?? presentIds(tenants),
    ...(extra.send ? { send: extra.send } : {}),
  });
const invitedAt = async (seatId: string) => (await steps(seatId)).find((s) => s.day === 1)!.dueAt.getTime();

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:rls-role`.';
    return;
  }
  state.rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  try {
    await state.rls.$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await assertRlsSubjectRole(state.rls, SUITE);

  for (const key of ['a', 'b'] as const) {
    const t = await admin.tenant.create({
      data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
      select: { id: true },
    });
    tenants.push(t.id);
    // NG-557: the job runs only for tenants whose M8 is ON and in plan (the gate in runOutreachSteps).
    await admin.subscription.create({ data: { tenantId: t.id, planId: 'pro', status: 'ACTIVE' } });
    await admin.moduleState.create({ data: { tenantId: t.id, moduleId: 'M8', status: 'ON' } });
    const ws = await admin.workspace.create({ data: { tenantId: t.id, name: `${RUN}-${key}`, slug: `${RUN}-${key}` } });
    const opp = await admin.opportunity.create({ data: { tenantId: t.id, workspaceId: ws.id, title: `${RUN} ${key}`, stage: 'G0' } });
    fx[key].tenant = t.id;
    fx[key].opp = opp.id;
    for (const name of ['accept', 'decline', 'silent', 'swap'] as const) {
      const seat = await admin.consortiumSeat.create({
        data: { tenantId: t.id, opportunityId: opp.id, roleKey: 'research', status: 'OPEN' },
      });
      fx[key].seats[name] = seat.id;
      for (const n of [1, 2]) {
        await admin.seatCandidate.create({
          data: { tenantId: t.id, seatId: seat.id, organizationId: org(`${key}-${name}`, n), score: 50, breakdown: MATCH_BREAKDOWN, rank: n },
        });
      }
    }
  }
  state.scope = { ...state.scope, tenantId: fx.a.tenant, userId: `${RUN}-user` };
  ready = true;
});

beforeEach((ctx) => {
  if (!ready) ctx.skip(skipReason);
});

afterAll(async () => {
  if (admin) {
    const ids = presentIds(tenants);
    await admin.outreachStep.deleteMany({ where: { tenantId: { in: ids } } }).catch(() => {});
    await admin.seatCandidate.deleteMany({ where: { tenantId: { in: ids } } }).catch(() => {});
    await admin.consortiumSeat.deleteMany({ where: { tenantId: { in: ids } } }).catch(() => {});
    await admin.moduleState.deleteMany({ where: { tenantId: { in: ids } } }).catch(() => {});
    await admin.subscription.deleteMany({ where: { tenantId: { in: ids } } }).catch(() => {});
    for (const id of ids) await admin.tenant.delete({ where: { id } }).catch(() => {});
  }
  await Promise.all([state.rls, admin].map((c) => c?.$disconnect().catch(() => {})));
});

describe('seat invitation → follow-up calendar (NG-53, live, fabrika_app)', () => {
  test('the invite opens one series of four PENDING steps on days 1/5/10/14; a second click opens none', async () => {
    const seat = fx.a.seats.accept;
    const before = Date.now();
    await m8.inviteCandidateToSeat(seat, org('a-accept'), fx.a.opp);
    const rows = await steps(seat);
    expect(rows.map((r) => [r.day, r.status, r.outcome])).toEqual([
      [1, 'PENDING', null],
      [5, 'PENDING', null],
      [10, 'PENDING', null],
      [14, 'PENDING', null],
    ]);
    expect(new Set(rows.map((r) => r.seriesId)).size).toBe(1);
    expect(rows.every((r) => r.tenantId === fx.a.tenant && r.organizationId === org('a-accept'))).toBe(true);
    const t0 = rows[0]!.dueAt.getTime();
    expect(t0).toBeGreaterThanOrEqual(before - 1000);
    expect(rows.map((r) => (r.dueAt.getTime() - t0) / DAY)).toEqual([0, 4, 9, 13]);

    await m8.inviteCandidateToSeat(seat, org('a-accept'), fx.a.opp);
    expect(await steps(seat)).toHaveLength(4);
  });

  test('flag off: the due step is drafted and nothing is sent, even with a sender wired', async () => {
    expect(outreachAutoSendEnabled()).toBe(false);
    const seat = fx.a.seats.accept;
    const sent: unknown[] = [];
    const r = await run(new Date((await invitedAt(seat)) + 60_000), { send: async (s) => void sent.push(s) });
    expect(sent).toEqual([]);
    expect(r).toMatchObject({ autoSend: false, sent: 0, tenantsFailed: 0 });
    expect((await steps(seat)).map((s) => s.status)).toEqual(['DRAFTED', 'PENDING', 'PENDING', 'PENDING']);
  });

  test('acceptance (confirmSeatAssignment) cancels the remaining steps at once', async () => {
    const seat = fx.a.seats.accept;
    await m8.confirmSeatAssignment(seat, fx.a.opp);
    expect((await steps(seat)).map((s) => [s.day, s.status, s.outcome])).toEqual([
      [1, 'DRAFTED', null],
      [5, 'CANCELLED', 'ACCEPTED'],
      [10, 'CANCELLED', 'ACCEPTED'],
      [14, 'CANCELLED', 'ACCEPTED'],
    ]);
    // A later run finds nothing to do for this seat.
    await run(new Date((await invitedAt(seat)) + 20 * DAY));
    expect((await steps(seat)).filter((s) => s.status === 'PENDING')).toHaveLength(0);
  });

  test('refusal (seat DECLINED by any path) cancels the remaining steps on the next run', async () => {
    const seat = fx.a.seats.decline;
    await m8.inviteCandidateToSeat(seat, org('a-decline'), fx.a.opp);
    await admin!.consortiumSeat.update({ where: { id: seat }, data: { status: 'DECLINED' } });
    await run(new Date((await invitedAt(seat)) + 4 * DAY + 60_000));
    expect((await steps(seat)).map((s) => [s.day, s.status, s.outcome])).toEqual([
      [1, 'CANCELLED', 'DECLINED'],
      [5, 'CANCELLED', 'DECLINED'],
      [10, 'CANCELLED', 'DECLINED'],
      [14, 'CANCELLED', 'DECLINED'],
    ]);
  });

  test('no answer: day 1 draft, two reminder drafts, day 14 records the end (NO_RESPONSE)', async () => {
    const seat = fx.a.seats.silent;
    await m8.inviteCandidateToSeat(seat, org('a-silent'), fx.a.opp);
    const t0 = await invitedAt(seat);
    for (const day of [1, 5, 10, 14]) await run(new Date(t0 + (day - 1) * DAY + 60_000));
    const rows = await steps(seat);
    expect(rows.map((s) => [s.day, s.status, s.outcome])).toEqual([
      [1, 'DRAFTED', null],
      [5, 'DRAFTED', null],
      [10, 'DRAFTED', null],
      [14, 'DONE', 'NO_RESPONSE'],
    ]);
    // A rerun of the last tick writes nothing.
    const again = await run(new Date(t0 + 13 * DAY + 60_000));
    expect(again).toMatchObject({ drafted: 0, closed: 0, cancelled: 0 });
  });

  test('inviting another organisation supersedes the first series and opens a new one', async () => {
    const seat = fx.a.seats.swap;
    await m8.inviteCandidateToSeat(seat, org('a-swap', 1), fx.a.opp);
    await m8.inviteCandidateToSeat(seat, org('a-swap', 2), fx.a.opp);
    const rows = await steps(seat);
    expect(rows).toHaveLength(8);
    expect(rows.filter((r) => r.organizationId === org('a-swap', 1)).map((r) => [r.status, r.outcome])).toEqual(
      Array(4).fill(['CANCELLED', 'SUPERSEDED']),
    );
    expect(rows.filter((r) => r.organizationId === org('a-swap', 2)).every((r) => r.status === 'PENDING')).toBe(true);
  });

  test('tenant B sees none of tenant A’s steps and cannot write one for A', async () => {
    const seatA = fx.a.seats.swap;
    const seen = await runTenant(fx.b.tenant, (tx) => tx.outreachStep.findMany({ where: { seatId: seatA } }));
    expect(seen).toEqual([]);
    const forged = runTenant(fx.b.tenant, (tx) =>
      tx.outreachStep.create({
        data: { tenantId: fx.a.tenant, seatId: seatA, organizationId: 'x', seriesId: `${RUN}-forged`, day: 1, dueAt: new Date() },
      }),
    );
    await expect(forged).rejects.toThrow();
    // A run over tenant B alone leaves A's pending steps untouched.
    const pendingBefore = (await steps(seatA)).filter((s) => s.status === 'PENDING').length;
    await run(new Date(Date.now() + 30 * DAY), { tenantIds: [fx.b.tenant] });
    expect((await steps(seatA)).filter((s) => s.status === 'PENDING').length).toBe(pendingBefore);
  });

  test('a step answered between the plan and its write is not drafted over (status PENDING guard)', async () => {
    // Own seat so no other test's series is involved. Day 1 is drafted; day 5 is due.
    const seat = await admin!.consortiumSeat.create({
      data: { tenantId: fx.a.tenant, opportunityId: fx.a.opp, roleKey: 'research', status: 'OPEN' },
      select: { id: true },
    });
    const organizationId = org('a-race');
    await admin!.seatCandidate.create({
      data: { tenantId: fx.a.tenant, seatId: seat.id, organizationId, score: 50, breakdown: MATCH_BREAKDOWN, rank: 1 },
    });
    await m8.inviteCandidateToSeat(seat.id, organizationId, fx.a.opp);
    const t0 = await invitedAt(seat.id);
    await run(new Date(t0 + 60_000)); // day 1 → DRAFTED
    const day5Due = new Date(t0 + 4 * DAY + 60_000);
    // Earlier tests leave other seats of tenant A with due steps; park them so the run's counts
    // (per tenant) describe this seat alone.
    await admin!.outreachStep.updateMany({
      where: { tenantId: fx.a.tenant, status: 'PENDING', seatId: { not: seat.id } },
      data: { status: 'DONE', outcome: 'MISSED', doneAt: new Date() },
    });

    // The race: once the run has read its due steps (its plan is built from that read), another
    // connection answers day 5 (CANCELLED/ACCEPTED) and commits. The run then writes its draft.
    // NG-553: the run locks the series (its only $queryRaw) right after that read, so the answer
    // lands just before the lock; after it, a writer of these rows would wait for the run.
    let answered = false;
    let raced = -1;
    const answerDay5 = async () => {
      if (answered) return;
      answered = true;
      const hit = await admin!.outreachStep.updateMany({
        where: { seatId: seat.id, day: 5, status: 'PENDING' },
        data: { status: 'CANCELLED', outcome: 'ACCEPTED', doneAt: new Date() },
      });
      raced = hit.count;
    };
    const racing = (tx: TenantTx): TenantTx =>
      new Proxy(tx, {
        get(target, prop) {
          const value: unknown = Reflect.get(target, prop);
          if (prop !== '$queryRaw' || typeof value !== 'function') return value;
          return async (...args: unknown[]) => {
            await answerDay5();
            return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          };
        },
      });

    const counts = await runTenant(fx.a.tenant, (tx) =>
      runTenantOutreachSteps(racing(tx), { tenantId: fx.a.tenant, now: new Date(day5Due), autoSend: false }),
    );
    expect(answered).toBe(true);
    expect(raced).toBe(1);
    expect(counts.drafted).toBe(0);
    expect((await steps(seat.id)).map((s) => [s.day, s.status, s.outcome])).toEqual([
      [1, 'DRAFTED', null],
      [5, 'CANCELLED', 'ACCEPTED'],
      [10, 'PENDING', null],
      [14, 'PENDING', null],
    ]);
  });
});

/**
 * NG-422 (K3-1, NG-53 finding): a due page cut at `take` used to split one series across two
 * runs. Three series, day 1 and day 5 of each due now, read in pages of two: the old page took
 * day 1 of two series, then day 1 of the third with day 5 of the first, so one series got two
 * reminders on two runs. A run must draft at most one step per series, and the series must end
 * with one draft in total (the latest due step), whatever the page size.
 */
describe('seri bazlı sayfalama: bir seriden en fazla bir taslak (NG-422, K3-1, live)', () => {
  test('page boundary never splits a series: one draft per series across consecutive runs', async () => {
    const tenant = await admin!.tenant.create({
      data: { name: `${RUN} page`, slug: `${RUN}-page`, country: 'TR', kind: 'ORGANIZATION' },
      select: { id: true },
    });
    tenants.push(tenant.id);
    const ws = await admin!.workspace.create({ data: { tenantId: tenant.id, name: `${RUN}-page`, slug: `${RUN}-page` } });
    const opp = await admin!.opportunity.create({
      data: { tenantId: tenant.id, workspaceId: ws.id, title: `${RUN} page`, stage: 'G0' },
    });
    const now = Date.now();
    const seriesIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const organizationId = org('page', i);
      const seat = await admin!.consortiumSeat.create({
        data: { tenantId: tenant.id, opportunityId: opp.id, roleKey: 'research', status: 'INVITED', organizationId },
        select: { id: true },
      });
      const seriesId = `${RUN}-page-series-${i}`;
      seriesIds.push(seriesId);
      const row = (day: number, dueAt: Date) => ({ tenantId: tenant.id, seatId: seat.id, organizationId, seriesId, day, dueAt });
      // Day 1 and day 5 are due now. Each series starts one second after the previous one, so the
      // due order interleaves the series across the page boundary; day 10 and 14 are in the future.
      await admin!.outreachStep.createMany({
        data: [
          row(1, new Date(now - 4 * DAY + i * 1000)),
          row(5, new Date(now - 60_000 + i * 1000)),
          row(10, new Date(now + 5 * DAY)),
          row(14, new Date(now + 9 * DAY)),
        ],
      });
    }

    let drafted = 0;
    let firstRunDrafted = -1;
    for (let k = 0; k < 5; k++) {
      const counts = await runTenant(tenant.id, (tx) =>
        runTenantOutreachSteps(tx, { tenantId: tenant.id, now: new Date(now), autoSend: false, pageSize: 2 }),
      );
      if (k === 0) firstRunDrafted = counts.drafted;
      drafted += counts.drafted;
      if (counts.drafted + counts.cancelled + counts.closed + counts.sent === 0) break;
    }

    const rows = await admin!.outreachStep.findMany({
      where: { tenantId: tenant.id },
      select: { seriesId: true, day: true, status: true, outcome: true },
    });
    for (const seriesId of seriesIds) {
      const mine = rows.filter((r) => r.seriesId === seriesId);
      expect(mine.filter((r) => r.status === 'DRAFTED').map((r) => r.day)).toEqual([5]);
      expect(mine.find((r) => r.day === 1)).toMatchObject({ status: 'CANCELLED', outcome: 'MISSED' });
    }
    // The page holds two series per run: the first run must draft exactly pageSize (2), so a
    // dropped `take` (all three series in one run) turns this red.
    expect(firstRunDrafted).toBe(2);
    expect(drafted).toBe(3);
  });
});

/**
 * NG-422 (K2-2, NG-53 finding): the PENDING guard of the draft write. The series' only due step
 * is read by the plan; before its write another connection answers the invitation (the step is
 * CANCELLED). The write must find no PENDING row: the step stays CANCELLED and nothing is drafted.
 * Mutant M3 (drop `status: 'PENDING'` from the per-step where) turns this test red.
 */
describe('iptal edilen adım interleaved taslak koşusunda ezilmez (NG-422, K2-2, live)', () => {
  test('a step cancelled between the plan and its draft write stays CANCELLED, drafted 0', async () => {
    // Tenant A (the session's tenant, so the invite is in scope). Its own seat, invited now.
    const seat = await admin!.consortiumSeat.create({
      data: { tenantId: fx.a.tenant, opportunityId: fx.a.opp, roleKey: 'research', status: 'OPEN' },
      select: { id: true },
    });
    const organizationId = org('cancel');
    await admin!.seatCandidate.create({
      data: { tenantId: fx.a.tenant, seatId: seat.id, organizationId, score: 50, breakdown: MATCH_BREAKDOWN, rank: 1 },
    });
    await m8.inviteCandidateToSeat(seat.id, organizationId, fx.a.opp);
    const seatId = requireId(seat.id, 'seat');
    // Only day 1 of this series is due at `now`: the plan's one draft is this row. Other seats of
    // tenant A are parked so the run's counts describe this seat alone (as in the test above).
    const t0 = await invitedAt(seatId);
    const now = new Date(t0 + 60_000);
    await admin!.outreachStep.updateMany({
      where: { tenantId: fx.a.tenant, status: 'PENDING', seatId: { not: seatId } },
      data: { status: 'DONE', outcome: 'MISSED', doneAt: new Date() },
    });

    // The race: after the run has read its due steps and before it locks the series (NG-553: its
    // only $queryRaw), another connection cancels the due row.
    let raced = -1;
    let answered = false;
    const answerBeforeWrite = async () => {
      if (answered) return;
      answered = true;
      const hit = await admin!.outreachStep.updateMany({
        where: { seatId, day: 1, status: 'PENDING' },
        data: { status: 'CANCELLED', outcome: 'ACCEPTED', doneAt: new Date() },
      });
      raced = hit.count;
    };
    const racing = (tx: TenantTx): TenantTx =>
      new Proxy(tx, {
        get(target, prop) {
          const value: unknown = Reflect.get(target, prop);
          if (prop !== '$queryRaw' || typeof value !== 'function') return value;
          return async (...args: unknown[]) => {
            await answerBeforeWrite();
            return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          };
        },
      });

    const counts = await runTenant(fx.a.tenant, (tx) =>
      runTenantOutreachSteps(racing(tx), { tenantId: fx.a.tenant, now, autoSend: false }),
    );
    expect(answered).toBe(true);
    expect(raced).toBe(1);
    expect(counts.drafted).toBe(0);
    const rows = await steps(seat.id);
    expect(rows.map((s) => [s.day, s.status, s.outcome])).toEqual([
      [1, 'CANCELLED', 'ACCEPTED'],
      [5, 'PENDING', null],
      [10, 'PENDING', null],
      [14, 'PENDING', null],
    ]);
  });
});
