// NG-555: the M8 write gate is tested in tests/modules/m8-write-gate.test.ts. The tests below check other rules
// and their tenants have no ModuleState M8 row, so this file lets the write gate through (other exports kept).
vi.mock('@/lib/modules/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/modules/access')>()),
  assertModuleWrite: async () => undefined,
}));

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { isForbiddenRole } from '@/lib/forbidden-role';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-420 (NG-53 crw K2-1): the invited organisation refuses the seat. On a real database:
 * `declineSeatInvitation` is the real server action; only the session (`requireTenantAction`) is
 * faked. Its transaction goes over `fabrika_app` (NOBYPASSRLS, asserted), so what tenant B cannot
 * see below is the row-level policy's doing. Fixtures and read-backs use the owner role.
 *
 * `.live`: needs Postgres and `pnpm db:rls-role`. Locally a missing database skips the file; in CI
 * it fails (tests/helpers/live-db-role.ts).
 */

const SUITE = 'seat-decline.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng420-${Date.now().toString(36)}`;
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
const m8 = await import('@/modules/m8/server/actions');
const { runOutreachSteps } = await import('@/lib/jobs/tasks/m8-outreach-steps');
type TenantTx = import('@/lib/db').TenantTx;

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let seq = 0;
const tenants: string[] = [];
const ctx: Record<'a' | 'b', { tenant: string; opp: string }> = { a: { tenant: '', opp: '' }, b: { tenant: '', opp: '' } };

const as = (key: 'a' | 'b', role = 'TENANT_OWNER') => {
  state.scope = { ...state.scope, tenantId: ctx[key].tenant, role };
};

/** Opens a seat, seats one candidate and invites it through the real action. */
async function invitedSeat(key: 'a' | 'b'): Promise<{ seat: string; org: string }> {
  as(key);
  const seat = await admin!.consortiumSeat.create({
    data: { tenantId: ctx[key].tenant, opportunityId: ctx[key].opp, roleKey: 'research', status: 'OPEN' },
    select: { id: true },
  });
  const org = `${RUN}-${key}-org-${++seq}`;
  await admin!.seatCandidate.create({
    data: { tenantId: ctx[key].tenant, seatId: seat.id, organizationId: org, score: 50, breakdown: MATCH_BREAKDOWN, rank: 1 },
  });
  await m8.inviteCandidateToSeat(seat.id, org, ctx[key].opp);
  return { seat: seat.id, org };
}

const seatRow = (seatId: string) =>
  admin!.consortiumSeat.findUniqueOrThrow({ where: { id: seatId }, select: { status: true, organizationId: true } });
const stepRows = (seatId: string) =>
  admin!.outreachStep.findMany({
    where: { seatId },
    select: { day: true, status: true, outcome: true, doneAt: true },
    orderBy: { day: 'asc' },
  });
const runTenant = <T>(tenantId: string, cb: (tx: TenantTx) => Promise<T>) => withTenantOn(state.rls!, tenantId, cb);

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
    // NG-557: the job acts only for tenants whose M8 is ON and in plan; without these rows the
    // gate skips the tenant and the job runs as a no-op over this fixture.
    await admin.subscription.create({ data: { tenantId: t.id, planId: 'pro', status: 'ACTIVE' } });
    await admin.moduleState.create({ data: { tenantId: t.id, moduleId: 'M8', status: 'ON' } });
    const ws = await admin.workspace.create({ data: { tenantId: t.id, name: `${RUN}-${key}`, slug: `${RUN}-${key}` } });
    const opp = await admin.opportunity.create({
      data: { tenantId: t.id, workspaceId: ws.id, title: `${RUN} ${key}`, stage: 'G0' },
    });
    ctx[key] = { tenant: t.id, opp: opp.id };
  }
  ready = true;
});

beforeEach((ctx2) => {
  if (!ready) ctx2.skip(skipReason);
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

describe('seat refusal → DECLINED and the follow-up calendar stops (NG-420, live, fabrika_app)', () => {
  test('a refusal turns the INVITED seat DECLINED and cancels all four steps with outcome DECLINED', async () => {
    const { seat, org } = await invitedSeat('a');
    as('a');
    const res = await m8.declineSeatInvitation({ seatId: seat, opportunityId: ctx.a.opp, expectedOrganizationId: org });
    expect(res).toEqual({ ok: true, changed: true });

    // The refusing organisation stays on the row: a later invite replaces it.
    expect(await seatRow(seat)).toEqual({ status: 'DECLINED', organizationId: org });
    const rows = await stepRows(seat);
    expect(rows.map((r) => [r.day, r.status, r.outcome])).toEqual([
      [1, 'CANCELLED', 'DECLINED'],
      [5, 'CANCELLED', 'DECLINED'],
      [10, 'CANCELLED', 'DECLINED'],
      [14, 'CANCELLED', 'DECLINED'],
    ]);
    expect(rows.every((r) => r.doneAt instanceof Date)).toBe(true);
  });

  test('a second refusal is a no-op: same answer, and the steps keep their first doneAt', async () => {
    const { seat, org } = await invitedSeat('a');
    as('a');
    await m8.declineSeatInvitation({ seatId: seat, opportunityId: ctx.a.opp, expectedOrganizationId: org });
    const first = await stepRows(seat);

    const again = await m8.declineSeatInvitation({ seatId: seat, opportunityId: ctx.a.opp, expectedOrganizationId: org });
    expect(again).toEqual({ ok: true, changed: false });
    expect(await seatRow(seat)).toEqual({ status: 'DECLINED', organizationId: org });
    expect(await stepRows(seat)).toEqual(first);
  });

  test('the refusal needs no job run: a later run sends nothing and drafts nothing for the seat', async () => {
    const { seat, org } = await invitedSeat('a');
    as('a');
    await m8.declineSeatInvitation({ seatId: seat, opportunityId: ctx.a.opp, expectedOrganizationId: org });
    // A second seat of the same tenant stays INVITED. The run must work it: that is the proof the
    // tenant was not skipped (NG-557 gate), so the job really ran over this fixture.
    const live = await invitedSeat('a');

    const send = vi.fn(async () => {});
    const result = await runOutreachSteps({
      now: new Date(Date.now() + 20 * DAY),
      autoSend: true,
      runTenant,
      tenantIds: presentIds(tenants),
      send,
    });
    expect(result.tenantsSkipped).toBe(0);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ seatId: seat }));
    const rows = await stepRows(seat);
    expect(rows.every((r) => r.status === 'CANCELLED' && r.outcome === 'DECLINED')).toBe(true);
    expect((await stepRows(live.seat)).some((r) => r.status !== 'PENDING')).toBe(true);
  });

  test('a seat that is not invited (OPEN) is refused and left alone', async () => {
    as('a');
    const open = await admin!.consortiumSeat.create({
      data: { tenantId: ctx.a.tenant, opportunityId: ctx.a.opp, roleKey: 'research', status: 'OPEN' },
      select: { id: true },
    });
    const res = await m8.declineSeatInvitation({ seatId: open.id, opportunityId: ctx.a.opp });
    expect(res).toEqual({ ok: false, code: 'SEAT_NOT_INVITED' });
    expect((await seatRow(open.id)).status).toBe('OPEN');
  });

  test('a refusal naming another organisation changes nothing: the invited one stays invited', async () => {
    const { seat, org } = await invitedSeat('a');
    as('a');
    const res = await m8.declineSeatInvitation({ seatId: seat, opportunityId: ctx.a.opp, expectedOrganizationId: `${org}-other` });
    expect(res).toEqual({ ok: false, code: 'SEAT_CHANGED' });
    expect(await seatRow(seat)).toEqual({ status: 'INVITED', organizationId: org });
    expect((await stepRows(seat)).every((r) => r.status === 'PENDING')).toBe(true);
  });

  test('a MEMBER is refused before anything is read or written', async () => {
    const { seat, org } = await invitedSeat('a');
    as('a', 'MEMBER');
    const err = await m8
      .declineSeatInvitation({ seatId: seat, opportunityId: ctx.a.opp, expectedOrganizationId: org })
      .then(() => null, (e: unknown) => e);
    expect(err && isForbiddenRole(err)).toBe(true);
    expect(await seatRow(seat)).toEqual({ status: 'INVITED', organizationId: org });
    expect((await stepRows(seat)).every((r) => r.status === 'PENDING')).toBe(true);
  });

  test("another tenant's seat is not found and is not touched", async () => {
    const { seat, org } = await invitedSeat('b');
    as('a');
    const res = await m8.declineSeatInvitation({ seatId: seat, opportunityId: ctx.b.opp, expectedOrganizationId: org });
    expect(res).toEqual({ ok: false, code: 'SEAT_NOT_FOUND' });
    expect(await seatRow(seat)).toEqual({ status: 'INVITED', organizationId: org });
    expect((await stepRows(seat)).every((r) => r.status === 'PENDING')).toBe(true);
  });

  test('an empty seat id is INVALID_INPUT and writes nothing', async () => {
    as('a');
    const res = await m8.declineSeatInvitation({ seatId: '', opportunityId: ctx.a.opp });
    expect(res).toEqual({ ok: false, code: 'INVALID_INPUT' });
  });
});
