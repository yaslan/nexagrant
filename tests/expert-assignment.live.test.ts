import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';
import type { TenantTx } from '@/lib/db';

/**
 * NG-61 (Uzman, S1) — the expert's authorization on a real database, over `fabrika_app`
 * (NOBYPASSRLS, asserted). The row half (`isAssigned`) and the decision (`decideCallEligibility`)
 * are measured here; nothing is mocked but the tenant client routing.
 *
 *  - an unassigned call and opportunity are unreadable (isAssigned false → the page answers notFound);
 *  - an assigned call is readable, and only that call shows up in the expert's list;
 *  - the setting off refuses the eligibility decision and writes nothing;
 *  - the setting on accepts it, stores it on the live row and writes an AuditEvent;
 *  - a call assignment does not open the call's opportunities;
 *  - a role change (EXPERT → MEMBER) keeps the old row, and that row grants nothing;
 *  - another tenant's expert reads none of these rows (RLS);
 *  - an EXPERT is not counted in the seats;
 *  - NG-441: the call catalogue (list and detail) shows every call to an expert, but the tenant
 *    data on a call (setting, decision) only on an assigned one, and opens no opportunity.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'expert-assignment.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng61-${Date.now().toString(36)}`;

const state = vi.hoisted(() => ({ rls: undefined as import('@prisma/client').PrismaClient | undefined }));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
  };
});

const { createDbClient, withTenantOn } = await import('@/lib/db');
const { isAssigned, assignedCallIds, passesExpertOpportunityGate } = await import(
  '@/lib/expert-assignment/server/access'
);
const { expertCallCatalog, expertCallView } = await import('@/lib/expert-assignment/server/catalog');
const { decideCallEligibility, EligibilityNotEnabledError, NotAssignedError } = await import(
  '@/lib/expert-assignment/server/eligibility'
);
const { seatMembershipWhere, seatInvitationRole, readSeatUsage } = await import('@/lib/billing/seat-limit');
const { readNgUsage } = await import('@/lib/billing/nexagrant/usage');
const { readNgBillingState } = await import('@/lib/billing/nexagrant/repository');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
const programmes: string[] = [];

type Fx = {
  tenantId: string;
  workspaceId: string;
  callId: string;
  oppId: string;
  expertId: string;
  /** A second EXPERT of the same tenant, seated on otherCallId and otherOppId (CRW-NG K1). */
  expert2Id: string;
  otherCallId: string;
  otherOppId: string;
};
let a: Fx;
let b: Fx;

function rls<T>(tenantId: string, cb: (tx: TenantTx) => Promise<T>): Promise<T> {
  return withTenantOn(state.rls!, tenantId, cb);
}

/**
 * NG-499: the same tenant-scoped transaction as {@link rls}, but at REPEATABLE READ. Under the
 * default READ COMMITTED each statement takes its own snapshot, and `Call` is a shared catalogue
 * that other live files insert into while this one runs; reads taken in separate statements can
 * then disagree about how many calls exist. One snapshot makes the count and the page agree.
 */
function rlsSnapshot<T>(tenantId: string, cb: (tx: TenantTx) => Promise<T>): Promise<T> {
  return state.rls!.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return cb(tx as TenantTx);
    },
    { isolationLevel: 'RepeatableRead' }
  );
}

async function user(key: string): Promise<string> {
  const u = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: key } });
  users.push(u.id);
  return u.id;
}

async function makeFixture(key: string): Promise<Fx> {
  const tenant = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(tenant.id);
  const workspace = await admin!.workspace.create({ data: { tenantId: tenant.id, name: key, slug: `ws-${key}` } });
  await admin!.tenantProfile.create({
    data: { tenantId: tenant.id, capabilities: 'x', keywords: [], trlRange: [], naceCodes: [], preferredRoles: [] },
  });
  const programmeId = `${RUN}-${key}-pr`;
  await admin!.programme.create({ data: { id: programmeId, name: key, sourceKey: `${RUN}-${key}` } });
  programmes.push(programmeId);
  const call = await admin!.call.create({ data: { programmeId, callIdentifier: `${RUN}-${key}-c`, title: key } });
  const otherCall = await admin!.call.create({ data: { programmeId, callIdentifier: `${RUN}-${key}-c2`, title: key } });
  const topic = await admin!.topic.create({
    data: { callId: call.id, identifier: `${RUN}-${key}-t`, title: key, deadlines: [] },
  });
  const opp = await admin!.opportunity.create({
    data: { tenantId: tenant.id, workspaceId: workspace.id, title: key, topicId: topic.id },
  });
  const otherOpp = await admin!.opportunity.create({
    data: { tenantId: tenant.id, workspaceId: workspace.id, title: `${key}-other`, topicId: topic.id },
  });
  const expertId = await user(`${key}-expert`);
  await admin!.membership.create({ data: { tenantId: tenant.id, userId: expertId, role: 'EXPERT' } });
  // CRW-NG K1: a second EXPERT in the same tenant, seated on the "other" call and opportunity.
  // With one expert per tenant the userId filter in isAssigned/assignedCallIds was never tested:
  // RLS alone already returned only that one expert's rows.
  const expert2Id = await user(`${key}-expert2`);
  await admin!.membership.create({ data: { tenantId: tenant.id, userId: expert2Id, role: 'EXPERT' } });
  await admin!.expertAssignment.create({ data: { tenantId: tenant.id, userId: expert2Id, callId: otherCall.id } });
  await admin!.expertAssignment.create({ data: { tenantId: tenant.id, userId: expert2Id, opportunityId: otherOpp.id } });
  return {
    tenantId: tenant.id,
    workspaceId: workspace.id,
    callId: call.id,
    oppId: opp.id,
    expertId,
    expert2Id,
    otherCallId: otherCall.id,
    otherOppId: otherOpp.id,
  };
}

async function assign(f: Fx, target: { callId: string } | { opportunityId: string }) {
  await admin!.expertAssignment.create({ data: { tenantId: f.tenantId, userId: f.expertId, ...target } });
}

async function setEligibility(tenantId: string, on: boolean) {
  await admin!.tenantProfile.update({ where: { tenantId }, data: { expertEligibilityApprovalEnabled: on } });
}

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
  a = await makeFixture('a');
  b = await makeFixture('b');
  ready = true;
});

afterAll(async () => {
  if (admin) {
    await admin.tenant.deleteMany({ where: { id: { in: presentIds(tenants) } } });
    await admin.user.deleteMany({ where: { id: { in: presentIds(users) } } });
    await admin.topic.deleteMany({ where: { identifier: { startsWith: RUN } } });
    await admin.call.deleteMany({ where: { callIdentifier: { startsWith: RUN } } });
    await admin.programme.deleteMany({ where: { id: { in: presentIds(programmes) } } });
    await admin.$disconnect();
  }
  await state.rls?.$disconnect();
});

describe('an unassigned call and opportunity are unreadable', () => {
  test('no assignment: isAssigned is false for the call and for the opportunity', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { callId: a.callId }))).toBe(false);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { opportunityId: a.oppId }))).toBe(false);
  });

  test('an eligibility decision on an unassigned call is refused and writes nothing', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await setEligibility(a.tenantId, true);
    await expect(
      rls(a.tenantId, (tx) =>
        decideCallEligibility(tx, { tenantId: a.tenantId, userId: a.expertId, callId: a.callId, decision: 'APPROVED' })
      )
    ).rejects.toBeInstanceOf(NotAssignedError);
    expect(await admin!.auditEvent.count({ where: { tenantId: a.tenantId, type: 'expert.call.eligibility.decided' } })).toBe(0);
  });
});

describe('an assigned call is readable, only that one', () => {
  test('assignment: isAssigned true, and the call is the only one listed', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await assign(a, { callId: a.callId });
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { callId: a.callId }))).toBe(true);
    expect(await rls(a.tenantId, (tx) => assignedCallIds(tx, a.tenantId, a.expertId))).toEqual([a.callId]);
  });

  test('the expert reads no other call of the tenant', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { callId: a.otherCallId }))).toBe(false);
  });
});

describe('another expert of the same tenant: their seats are not mine (CRW-NG K1)', () => {
  // S1 decision 4: no per-user policy, RLS lets every expert of the tenant see every row. Only the
  // userId filter of isAssigned / assignedCallIds stands between expert and expert2.
  test('the fixture is real: expert2 holds otherCallId and otherOppId', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expert2Id, { callId: a.otherCallId }))).toBe(true);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expert2Id, { opportunityId: a.otherOppId }))).toBe(true);
    expect(await rls(a.tenantId, (tx) => assignedCallIds(tx, a.tenantId, a.expert2Id))).toEqual([a.otherCallId]);
  });

  test('isAssigned: expert2’s call and opportunity are not the expert’s', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { callId: a.otherCallId }))).toBe(false);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { opportunityId: a.otherOppId }))).toBe(false);
  });

  test('assignedCallIds: expert2’s call is not in the expert’s list', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const mine = await rls(a.tenantId, (tx) => assignedCallIds(tx, a.tenantId, a.expertId));
    expect(mine).not.toContain(a.otherCallId);
    expect(mine).toEqual([a.callId]);
  });

  test('decideCallEligibility on expert2’s call: NotAssignedError, expert2’s row unchanged', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await setEligibility(a.tenantId, true);
    const before = await admin!.expertAssignment.findFirstOrThrow({
      where: { tenantId: a.tenantId, userId: a.expert2Id, callId: a.otherCallId },
    });
    await expect(
      rls(a.tenantId, (tx) =>
        decideCallEligibility(tx, { tenantId: a.tenantId, userId: a.expertId, callId: a.otherCallId, decision: 'REJECTED' })
      )
    ).rejects.toBeInstanceOf(NotAssignedError);
    const after = await admin!.expertAssignment.findFirstOrThrow({ where: { id: before.id } });
    expect(after).toEqual(before);
    expect(after.eligibilityDecision).toBeNull();
    expect(
      await admin!.auditEvent.count({
        where: { tenantId: a.tenantId, type: 'expert.call.eligibility.decided', target: a.otherCallId },
      })
    ).toBe(0);
    await setEligibility(a.tenantId, false);
  });
});

describe('the tenant setting gates the eligibility decision', () => {
  test('setting off: refused, nothing stored', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await setEligibility(a.tenantId, false);
    await expect(
      rls(a.tenantId, (tx) =>
        decideCallEligibility(tx, { tenantId: a.tenantId, userId: a.expertId, callId: a.callId, decision: 'APPROVED' })
      )
    ).rejects.toBeInstanceOf(EligibilityNotEnabledError);
    const row = await admin!.expertAssignment.findFirst({ where: { tenantId: a.tenantId, callId: a.callId } });
    expect(row?.eligibilityDecision).toBeNull();
  });

  test('setting on: the decision is stored on the live row and audited', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await setEligibility(a.tenantId, true);
    await rls(a.tenantId, (tx) =>
      decideCallEligibility(tx, {
        tenantId: a.tenantId,
        userId: a.expertId,
        callId: a.callId,
        decision: 'APPROVED',
        note: 'ön değerlendirme',
      })
    );
    const row = await admin!.expertAssignment.findFirst({ where: { tenantId: a.tenantId, callId: a.callId } });
    expect(row?.eligibilityDecision).toBe('APPROVED');
    expect(row?.eligibilityNote).toBe('ön değerlendirme');
    const audit = await admin!.auditEvent.findFirst({
      where: { tenantId: a.tenantId, type: 'expert.call.eligibility.decided', target: a.callId },
    });
    expect(audit?.actorId).toBe(a.expertId);
    expect(audit?.data).toEqual({ decision: 'APPROVED' });
  });
});

describe('a call assignment does not open its opportunities', () => {
  test('the expert holds the call but no opportunity of it', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { callId: a.callId }))).toBe(true);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { opportunityId: a.oppId }))).toBe(false);
  });

  test('an opportunity assignment opens that opportunity only', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await assign(a, { opportunityId: a.oppId });
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { opportunityId: a.oppId }))).toBe(true);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { opportunityId: a.otherOppId }))).toBe(false);
  });
});

describe('a role change takes the grant away', () => {
  test('EXPERT → MEMBER: the old live row grants nothing', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await admin!.membership.update({
      where: { tenantId_userId: { tenantId: a.tenantId, userId: a.expertId } },
      data: { role: 'MEMBER' },
    });
    expect(await admin!.expertAssignment.count({ where: { tenantId: a.tenantId, userId: a.expertId, revokedAt: null } })).toBeGreaterThan(0);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { callId: a.callId }))).toBe(false);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { opportunityId: a.oppId }))).toBe(false);
    expect(await rls(a.tenantId, (tx) => assignedCallIds(tx, a.tenantId, a.expertId))).toEqual([]);
  });
});

describe('tenant isolation of the expert grant', () => {
  test('tenant B reads none of tenant A’s assignment through RLS', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await admin!.membership.update({
      where: { tenantId_userId: { tenantId: a.tenantId, userId: a.expertId } },
      data: { role: 'EXPERT' },
    });
    const seen = await rls(b.tenantId, (tx) =>
      tx.expertAssignment.findMany({ where: { callId: a.callId }, select: { id: true } })
    );
    expect(seen).toEqual([]);
    expect(await rls(b.tenantId, (tx) => isAssigned(tx, b.tenantId, a.expertId, { callId: a.callId }))).toBe(false);
  });
});

describe('an EXPERT is not a seat', () => {
  test('the seat filter leaves EXPERT memberships out and counts the others', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const counted = await rls(a.tenantId, (tx) => tx.membership.count({ where: seatMembershipWhere(a.tenantId) }));
    const all = await admin!.membership.count({ where: { tenantId: a.tenantId } });
    const experts = await admin!.membership.count({ where: { tenantId: a.tenantId, role: 'EXPERT' } });
    expect(experts).toBe(2);
    expect(counted).toBe(all - experts);
  });

  test('an EXPERT invitation takes no seat either', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    expect(seatInvitationRole()).toEqual({ role: { not: 'EXPERT' } });
  });

  // CRW-NG D2: the two real counters, measured on the database. The address passed as "about to
  // be invited" is a third one, so neither pending invitation is left out by that rule.
  const probe = `${RUN}-probe@example.com`;

  async function invite(email: string, role: 'EXPERT' | 'MEMBER') {
    await admin!.invitation.create({
      data: {
        tenantId: a.tenantId,
        email,
        role,
        tokenHash: `${RUN}-${email}`,
        expires: new Date(Date.now() + 86_400_000),
      },
    });
  }

  async function ngSeatsUsed(): Promise<number | undefined> {
    return rls(a.tenantId, async (tx) => {
      // The usage counter only runs for a subscription tenant; the fixture tenant has none, so the
      // fallback state is read and named a subscription. countSeats does not look at the plan.
      const s = await readNgBillingState(tx, a.tenantId);
      return (await readNgUsage(tx, a.tenantId, undefined, { ...s, source: 'subscription' }))?.seats.used;
    });
  }

  test('a pending EXPERT invitation: readSeatUsage and the usage counter do not grow', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const before = await rls(a.tenantId, (tx) => readSeatUsage(tx, a.tenantId, probe));
    const ngBefore = await ngSeatsUsed();
    expect(ngBefore).toBe(before.members + before.pendingInvitations);

    await invite(`${RUN}-expert-invitee@example.com`, 'EXPERT');
    expect(await admin!.invitation.count({ where: { tenantId: a.tenantId, role: 'EXPERT', acceptedAt: null } })).toBe(1);

    const after = await rls(a.tenantId, (tx) => readSeatUsage(tx, a.tenantId, probe));
    expect(after.pendingInvitations).toBe(before.pendingInvitations);
    expect(after.members).toBe(before.members);
    expect(await ngSeatsUsed()).toBe(ngBefore);
  });

  test('control: a pending MEMBER invitation does take a seat in both counters', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const before = await rls(a.tenantId, (tx) => readSeatUsage(tx, a.tenantId, probe));
    const ngBefore = await ngSeatsUsed();
    await invite(`${RUN}-member-invitee@example.com`, 'MEMBER');
    const after = await rls(a.tenantId, (tx) => readSeatUsage(tx, a.tenantId, probe));
    expect(after.pendingInvitations).toBe(before.pendingInvitations + 1);
    expect(await ngSeatsUsed()).toBe((ngBefore ?? 0) + 1);
  });
});

describe('a shared Call with assignment rows is not deleted from under them (CRW-NG D1)', () => {
  test('deleting a seated call is refused (ON DELETE RESTRICT) and the rows stay', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const rows = await admin!.expertAssignment.count({ where: { callId: a.otherCallId } });
    expect(rows).toBeGreaterThan(0);
    await expect(admin!.call.delete({ where: { id: a.otherCallId } })).rejects.toThrow();
    expect(await admin!.call.count({ where: { id: a.otherCallId } })).toBe(1);
    expect(await admin!.expertAssignment.count({ where: { callId: a.otherCallId } })).toBe(rows);
  });
});

describe('NG-441: the call catalogue is open to every expert, the tenant data is not', () => {
  // State at this point: expert holds a.callId (decision APPROVED, setting on) and a.oppId;
  // expert2 holds a.otherCallId and a.otherOppId; the expert is an EXPERT member again.
  async function wholeCatalogue(tenantId: string): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = [];
    for (let page = 1; page <= 500; page += 1) {
      const p = await rls(tenantId, (tx) => expertCallCatalog(tx, page));
      out.push(...(p.calls as unknown as Array<Record<string, unknown>>));
      if (!p.hasNext) break;
    }
    return out;
  }

  test('NG-443: ?sayfa=999999 reads the last page of the real catalogue, not an empty offset', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    // One snapshot for the count and the page: see rlsSnapshot (NG-499).
    const { total, p } = await rlsSnapshot(a.tenantId, async (tx) => ({
      total: await tx.call.count(),
      p: await expertCallCatalog(tx, 999999),
    }));
    const lastPage = Math.max(1, Math.ceil(total / 50));
    expect(p.page).toBe(lastPage);
    expect(p.hasNext).toBe(false);
    expect(p.calls.length).toBe(total - (lastPage - 1) * 50);
    expect(p.calls.length).toBeGreaterThan(0);
  });

  test('the catalogue lists unassigned calls too, its own tenant’s and every other’s, with catalogue columns only', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const rows = await wholeCatalogue(a.tenantId);
    const ids = rows.map((r) => r.id);
    expect(ids).toContain(a.callId);
    expect(ids).toContain(a.otherCallId);
    expect(ids).toContain(b.callId);
    for (const r of rows) expect(Object.keys(r).sort()).toEqual(['callIdentifier', 'id', 'title']);
  });

  test('an unassigned call: the call is shown, its tenant data is not (expert2’s decision stays hidden)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const seat = await admin!.expertAssignment.findFirstOrThrow({
      where: { tenantId: a.tenantId, userId: a.expert2Id, callId: a.otherCallId },
      select: { id: true },
    });
    await admin!.expertAssignment.update({ where: { id: seat.id }, data: { eligibilityDecision: 'REJECTED' } });
    const view = await rls(a.tenantId, (tx) =>
      expertCallView(tx, { tenantId: a.tenantId, userId: a.expertId, callId: a.otherCallId })
    );
    expect(view).toEqual({
      call: { id: a.otherCallId, title: 'a', callIdentifier: `${RUN}-a-c2` },
      assigned: false,
      eligibilityEnabled: false,
      decision: null,
    });
    const own = await rls(a.tenantId, (tx) =>
      expertCallView(tx, { tenantId: a.tenantId, userId: a.expert2Id, callId: a.otherCallId })
    );
    expect(own?.assigned).toBe(true);
    expect(own?.decision).toBe('REJECTED');
  });

  test('an assigned call: the tenant setting and the expert’s own decision are shown', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const view = await rls(a.tenantId, (tx) =>
      expertCallView(tx, { tenantId: a.tenantId, userId: a.expertId, callId: a.callId })
    );
    expect(view?.assigned).toBe(true);
    expect(view?.eligibilityEnabled).toBe(true);
    expect(view?.decision).toBe('APPROVED');
  });

  test('another tenant’s expert reads the call but none of tenant A’s decision on it', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const view = await rls(b.tenantId, (tx) =>
      expertCallView(tx, { tenantId: b.tenantId, userId: b.expertId, callId: a.callId })
    );
    expect(view).toEqual({
      call: { id: a.callId, title: 'a', callIdentifier: `${RUN}-a-c` },
      assigned: false,
      eligibilityEnabled: false,
      decision: null,
    });
  });

  test('a call that does not exist is still null (the page answers 404)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const view = await rls(a.tenantId, (tx) =>
      expertCallView(tx, { tenantId: a.tenantId, userId: a.expertId, callId: `${RUN}-missing` })
    );
    expect(view).toBeNull();
  });

  test('the opportunity door is unchanged: reading the catalogue opens no opportunity', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const gate = (opportunity: string) =>
      rls(a.tenantId, (tx) =>
        passesExpertOpportunityGate(tx, { tenantId: a.tenantId, userId: a.expertId, role: 'EXPERT', opportunity })
      );
    expect(await gate(a.otherOppId)).toBe(false);
    expect(await gate(a.oppId)).toBe(true);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { opportunityId: a.otherOppId }))).toBe(false);
  });

  test('a decision on an unassigned catalogue call is still refused and writes nothing', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await expect(
      rls(a.tenantId, (tx) =>
        decideCallEligibility(tx, { tenantId: a.tenantId, userId: a.expertId, callId: b.callId, decision: 'APPROVED' })
      )
    ).rejects.toBeInstanceOf(NotAssignedError);
    expect(
      await admin!.auditEvent.count({
        where: { tenantId: a.tenantId, type: 'expert.call.eligibility.decided', target: b.callId },
      })
    ).toBe(0);
  });
});
