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
 *  - an EXPERT is not counted in the seats.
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
const { isAssigned, assignedCallIds } = await import('@/lib/expert-assignment/server/access');
const { decideCallEligibility, EligibilityNotEnabledError, NotAssignedError } = await import(
  '@/lib/expert-assignment/server/eligibility'
);
const { seatMembershipWhere, seatInvitationRole } = await import('@/lib/billing/seat-limit');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
const programmes: string[] = [];

type Fx = { tenantId: string; workspaceId: string; callId: string; oppId: string; expertId: string; otherCallId: string; otherOppId: string };
let a: Fx;
let b: Fx;

function rls<T>(tenantId: string, cb: (tx: TenantTx) => Promise<T>): Promise<T> {
  return withTenantOn(state.rls!, tenantId, cb);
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
  return {
    tenantId: tenant.id,
    workspaceId: workspace.id,
    callId: call.id,
    oppId: opp.id,
    expertId,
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
    expect(experts).toBe(1);
    expect(counted).toBe(all - experts);
  });

  test('an EXPERT invitation takes no seat either', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    expect(seatInvitationRole()).toEqual({ role: { not: 'EXPERT' } });
  });
});
