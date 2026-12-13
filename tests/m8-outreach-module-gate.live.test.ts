import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

/**
 * NG-557 (NG-555 Ö-6, patron K-0022 = A): the m8-outreach-steps job respects the M8 module gate
 * per tenant. A tenant whose M8 is not ON keeps its PENDING steps exactly as they are (nothing
 * drafted, sent, cancelled or closed); when M8 is switched on again, the next run works the same
 * steps from where they stood.
 *
 * `runOutreachSteps` runs over the real database as `fabrika_app` (NOBYPASSRLS, asserted); the
 * module decision reads `ModuleState` and `Subscription` through the same `withTenant` path.
 *
 * `.live`: needs Postgres and `pnpm db:rls-role`. Locally a missing database skips the file; in CI
 * it fails (tests/helpers/live-db-role.ts).
 */

const SUITE = 'm8-outreach-module-gate.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng557-${Date.now().toString(36)}`;
const DAY = 86_400_000;

const state = vi.hoisted(() => ({ rls: undefined as import('@prisma/client').PrismaClient | undefined }));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  const withTenant = (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
    actual.withTenantOn(state.rls!, tenantId, cb);
  return { ...actual, withTenant };
});

const { createDbClient, withTenantOn } = await import('@/lib/db');
const { runOutreachSteps } = await import('@/lib/jobs/tasks/m8-outreach-steps');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let tenantId = '';
let seatId = '';
let organizationId = '';
let otherTenantId = '';
let otherSeatId = '';

const runTenant = <T>(id: string, cb: (tx: import('@/lib/db').TenantTx) => Promise<T>) =>
  withTenantOn(state.rls!, id, cb);

const stepRows = () =>
  admin!.outreachStep.findMany({
    where: { seatId },
    select: { day: true, status: true, outcome: true, doneAt: true },
    orderBy: { day: 'asc' },
  });

const setModuleM8 = (status: 'OFF' | 'ON') =>
  admin!.moduleState.update({
    where: { tenantId_moduleId: { tenantId: requireId(tenantId, 'tenantId'), moduleId: 'M8' } },
    data: { status },
  });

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

  const t = await admin.tenant.create({
    data: { name: `${RUN} t`, slug: `${RUN}-t`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenantId = t.id;
  // The plan includes M8 (as tests/api-module-gate.live.test.ts does); only the switch is closed.
  await admin.subscription.create({ data: { tenantId, planId: 'pro', status: 'ACTIVE' } });
  await admin.moduleState.create({ data: { tenantId, moduleId: 'M8', status: 'OFF' } });

  organizationId = `${RUN}-org`;
  seatId = await invitedSeatWithSteps(tenantId, organizationId, RUN);

  // A second tenant with M8 ON. The error test fails the first tenant's gate read and checks that
  // this one is still worked.
  const t2 = await admin.tenant.create({
    data: { name: `${RUN} u`, slug: `${RUN}-u`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  otherTenantId = t2.id;
  await admin.subscription.create({ data: { tenantId: otherTenantId, planId: 'pro', status: 'ACTIVE' } });
  await admin.moduleState.create({ data: { tenantId: otherTenantId, moduleId: 'M8', status: 'ON' } });
  otherSeatId = await invitedSeatWithSteps(otherTenantId, `${RUN}-org-u`, `${RUN}-u`);
  ready = true;
});

/** One INVITED seat with its four follow-up steps: day 1 and day 5 due now, day 10 and day 14 not. */
async function invitedSeatWithSteps(tenant: string, org: string, label: string): Promise<string> {
  const ws = await admin!.workspace.create({ data: { tenantId: tenant, name: label, slug: label } });
  const opp = await admin!.opportunity.create({ data: { tenantId: tenant, workspaceId: ws.id, title: label, stage: 'G0' } });
  const seat = await admin!.consortiumSeat.create({
    data: { tenantId: tenant, opportunityId: opp.id, roleKey: 'research', status: 'INVITED', organizationId: org },
  });
  const invitedAt = Date.now() - 5 * DAY;
  const seriesId = `${label}-series`;
  await admin!.outreachStep.createMany({
    data: [1, 5, 10, 14].map((day) => ({
      tenantId: tenant,
      seatId: seat.id,
      organizationId: org,
      seriesId,
      day,
      dueAt: new Date(invitedAt + (day - 1) * DAY),
    })),
  });
  return seat.id;
}

beforeEach((ctx) => {
  if (!ready) ctx.skip(skipReason);
});

afterAll(async () => {
  if (admin) {
    const ids = presentIds([tenantId, otherTenantId]);
    await admin.outreachStep.deleteMany({ where: { tenantId: { in: ids } } }).catch(() => {});
    await admin.consortiumSeat.deleteMany({ where: { tenantId: { in: ids } } }).catch(() => {});
    await admin.moduleState.deleteMany({ where: { tenantId: { in: ids } } }).catch(() => {});
    await admin.subscription.deleteMany({ where: { tenantId: { in: ids } } }).catch(() => {});
    for (const id of ids) await admin.tenant.delete({ where: { id } }).catch(() => {});
  }
  await Promise.all([state.rls, admin].map((c) => c?.$disconnect().catch(() => {})));
});

describe('m8-outreach-steps respects the M8 module gate per tenant (NG-557, live, fabrika_app)', () => {
  test('M8 OFF: the run leaves every step exactly as it was, drafts and sends nothing, and counts the tenant as skipped', async () => {
    const before = await stepRows();
    expect(before.every((s) => s.status === 'PENDING')).toBe(true);

    const send = vi.fn(async () => {});
    const result = await runOutreachSteps({
      now: new Date(),
      autoSend: true,
      send,
      runTenant,
      tenantIds: [tenantId],
    });

    expect(send).not.toHaveBeenCalled();
    expect(result.drafted).toBe(0);
    expect(result.sent).toBe(0);
    expect(result.cancelled).toBe(0);
    expect(result.closed).toBe(0);
    expect(result.tenantsSkipped).toBe(1);
    expect(await stepRows()).toEqual(before);
  });

  test('M8 ON again: the next run works the pending steps from where they stood', async () => {
    await setModuleM8('ON');

    const result = await runOutreachSteps({
      now: new Date(),
      autoSend: false,
      runTenant,
      tenantIds: [tenantId],
    });

    expect(result.tenantsSkipped).toBe(0);
    expect(result.drafted).toBe(1);
    const rows = await stepRows();
    const byDay = Object.fromEntries(rows.map((r) => [r.day, r.status]));
    expect(byDay[5]).toBe('DRAFTED');
    expect(byDay[1]).toBe('CANCELLED');
    expect(byDay[10]).toBe('PENDING');
    expect(byDay[14]).toBe('PENDING');
  });

  test('a gate read that throws counts the tenant as failed, leaves its steps alone, and the other tenant still runs', async () => {
    const before = await stepRows();
    const send = vi.fn(async () => {});
    const result = await runOutreachSteps({
      now: new Date(),
      autoSend: true,
      send,
      runTenant,
      tenantIds: [tenantId, otherTenantId],
      // Only the first tenant's access read fails; the second is allowed, so this checks the job
      // carries on after one tenant's failure (fail-closed for that tenant, not for the run).
      moduleAccess: async (id) => {
        if (id === tenantId) throw new Error('gate read failed');
        return { allowed: true };
      },
    });

    expect(result.tenantsFailed).toBe(1);
    expect(result.errors).toEqual(['gate read failed']);
    expect(result.tenantsSkipped).toBe(0);
    // Only the other tenant's step may reach the sender; nothing of the failed tenant does.
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ seatId }));
    expect(await stepRows()).toEqual(before);
    const otherRows = await admin!.outreachStep.findMany({ where: { seatId: otherSeatId }, select: { status: true } });
    expect(otherRows.some((r) => r.status !== 'PENDING')).toBe(true);
  });
});
