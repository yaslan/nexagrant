import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';
import type { TenantTx } from '@/lib/db';

/**
 * NG-439 — the tenant admin's assignment functions on a real database, over `fabrika_app`
 * (NOBYPASSRLS, asserted):
 *
 *  - assign to a call (by identifier) and to an opportunity: one live row each + an AuditEvent;
 *    the expert's own read path (`isAssigned`, `assignedCallIds`) then sees it;
 *  - refusals write nothing: a non-EXPERT member, an unknown call, another tenant's opportunity,
 *    a soft-deleted opportunity of the same tenant, a second live seat on the same target;
 *  - the opportunity lookup's tenant filter is pinned without RLS: the owner connection (BYPASSRLS)
 *    offers another tenant's opportunity id and the app-level `tenantId` match must still refuse it
 *    (NG-448; RLS alone hides it on `fabrika_app`, so removing the filter would otherwise stay green);
 *  - revoke keeps the row as history (revokedAt, revokedById), closes the expert's access, and a
 *    second revoke (or another tenant's id) changes nothing and writes no second audit row;
 *  - after a revoke the same seat can be given again (the partial unique index counts live rows);
 *  - an assignment racing a member removal (NG-449 O-1 / NG-460), both orders: assignment first
 *    (the removal closes the new seat) and removal first (the assignment waits on the membership
 *    row lock, then refuses as notExpert). Neither leaves a live seat without a membership;
 *  - the eligibility switch: changed / unchanged / noProfile, audit only on a change.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'expert-assignment-admin.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng439-${Date.now().toString(36)}`;

const { createDbClient, withTenantOn } = await import('@/lib/db');
const { isAssigned, assignedCallIds } = await import('@/lib/expert-assignment/server/access');
const {
  assignExpert,
  revokeExpertAssignment,
  revokeAllSeatsOf,
  setExpertEligibilityApproval,
  listLiveAssignments,
  listTenantExperts,
  AssignmentRefusedError,
  SEATS_REVOKED_ON_REMOVAL,
} = await import('@/lib/expert-assignment/server/admin');

let rlsClient: PrismaClient | undefined;
let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
const programmes: string[] = [];

type Fx = {
  tenantId: string;
  adminId: string;
  expertId: string;
  memberId: string;
  callIdentifier: string;
  callId: string;
  oppId: string;
  deletedOppId: string;
};
let a: Fx;
let b: Fx;
let noProfileTenant = '';

function rls<T>(tenantId: string, cb: (tx: TenantTx) => Promise<T>): Promise<T> {
  return withTenantOn(rlsClient!, tenantId, cb);
}

async function user(key: string): Promise<string> {
  const u = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: key } });
  users.push(u.id);
  return u.id;
}

async function tenant(key: string): Promise<string> {
  const t = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(t.id);
  return t.id;
}

async function makeFixture(key: string): Promise<Fx> {
  const tenantId = await tenant(key);
  const workspace = await admin!.workspace.create({ data: { tenantId, name: key, slug: `ws-${key}` } });
  await admin!.tenantProfile.create({
    data: { tenantId, capabilities: 'x', keywords: [], trlRange: [], naceCodes: [], preferredRoles: [] },
  });
  const programmeId = `${RUN}-${key}-pr`;
  await admin!.programme.create({ data: { id: programmeId, name: key, sourceKey: `${RUN}-${key}` } });
  programmes.push(programmeId);
  const callIdentifier = `${RUN}-${key}-c`;
  const call = await admin!.call.create({ data: { programmeId, callIdentifier, title: `${key} call` } });
  const opp = await admin!.opportunity.create({ data: { tenantId, workspaceId: workspace.id, title: `${key} opp` } });
  const deletedOpp = await admin!.opportunity.create({
    data: { tenantId, workspaceId: workspace.id, title: `${key} deleted opp`, deletedAt: new Date('2026-12-01T00:00:00Z') },
  });
  const adminId = await user(`${key}-admin`);
  await admin!.membership.create({ data: { tenantId, userId: adminId, role: 'TENANT_ADMIN' } });
  const expertId = await user(`${key}-expert`);
  await admin!.membership.create({ data: { tenantId, userId: expertId, role: 'EXPERT' } });
  const memberId = await user(`${key}-member`);
  await admin!.membership.create({ data: { tenantId, userId: memberId, role: 'MEMBER' } });
  return { tenantId, adminId, expertId, memberId, callIdentifier, callId: call.id, oppId: opp.id, deletedOppId: deletedOpp.id };
}

function auditCount(tenantId: string, type: string): Promise<number> {
  return admin!.auditEvent.count({ where: { tenantId, type } });
}

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:rls-role`.';
    return;
  }
  rlsClient = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  try {
    await rlsClient.$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await assertRlsSubjectRole(rlsClient, SUITE);
  a = await makeFixture('a');
  b = await makeFixture('b');
  noProfileTenant = await tenant('noprofile');
  ready = true;
});

afterAll(async () => {
  if (admin) {
    await admin.tenant.deleteMany({ where: { id: { in: presentIds(tenants) } } });
    await admin.user.deleteMany({ where: { id: { in: presentIds(users) } } });
    await admin.call.deleteMany({ where: { callIdentifier: { startsWith: RUN } } });
    await admin.programme.deleteMany({ where: { id: { in: presentIds(programmes) } } });
    await admin.$disconnect();
  }
  await rlsClient?.$disconnect();
});

describe('assign', () => {
  test('lists only the EXPERT members as assignable', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const experts = await rls(a.tenantId, (tx) => listTenantExperts(tx, a.tenantId));
    expect(experts.map((e) => e.userId)).toEqual([a.expertId]);
  });

  test('a call seat by identifier: one live row, an audit row, and the expert now sees the call', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const id = await rls(a.tenantId, (tx) =>
      assignExpert(tx, { tenantId: a.tenantId, actorId: a.adminId, userId: a.expertId, target: { kind: 'call', callIdentifier: ` ${a.callIdentifier} ` } })
    );
    const row = await admin!.expertAssignment.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ tenantId: a.tenantId, userId: a.expertId, callId: a.callId, opportunityId: null, assignedById: a.adminId, revokedAt: null });
    expect(await auditCount(a.tenantId, 'expert.assignment.created')).toBe(1);
    expect(await rls(a.tenantId, (tx) => assignedCallIds(tx, a.tenantId, a.expertId))).toEqual([a.callId]);
  });

  test('an opportunity seat: the expert passes isAssigned on it', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rls(a.tenantId, (tx) =>
      assignExpert(tx, { tenantId: a.tenantId, actorId: a.adminId, userId: a.expertId, target: { kind: 'opportunity', opportunityId: a.oppId } })
    );
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { opportunityId: a.oppId }))).toBe(true);
    const live = await rls(a.tenantId, (tx) => listLiveAssignments(tx, a.tenantId));
    expect(live).toHaveLength(2);
    expect(live.find((r) => r.opportunity)?.opportunity?.id).toBe(a.oppId);
  });

  test.for([
    ['a MEMBER', () => ({ userId: a.memberId, target: { kind: 'call' as const, callIdentifier: a.callIdentifier } }), 'notExpert'],
    ["another tenant's expert", () => ({ userId: b.expertId, target: { kind: 'call' as const, callIdentifier: a.callIdentifier } }), 'notExpert'],
    ['an unknown call', () => ({ userId: a.expertId, target: { kind: 'call' as const, callIdentifier: `${RUN}-nope` } }), 'targetNotFound'],
    ["another tenant's opportunity", () => ({ userId: a.expertId, target: { kind: 'opportunity' as const, opportunityId: b.oppId } }), 'targetNotFound'],
    ['a soft-deleted opportunity', () => ({ userId: a.expertId, target: { kind: 'opportunity' as const, opportunityId: a.deletedOppId } }), 'targetNotFound'],
    ['a second live seat on the same call', () => ({ userId: a.expertId, target: { kind: 'call' as const, callIdentifier: a.callIdentifier } }), 'alreadyAssigned'],
  ] as const)('refuses %s and writes nothing', async ([, input, reason], ctx) => {
    if (!ready) return ctx.skip(skipReason);
    // Count this tenant's rows only: other live suites share this DB and write in parallel.
    const rowsBefore = await admin!.expertAssignment.count({ where: { tenantId: a.tenantId } });
    const auditsBefore = await auditCount(a.tenantId, 'expert.assignment.created');
    const error = await rls(a.tenantId, (tx) => assignExpert(tx, { tenantId: a.tenantId, actorId: a.adminId, ...input() })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AssignmentRefusedError);
    expect((error as InstanceType<typeof AssignmentRefusedError>).reason).toBe(reason);
    expect(await admin!.expertAssignment.count({ where: { tenantId: a.tenantId } })).toBe(rowsBefore);
    expect(await auditCount(a.tenantId, 'expert.assignment.created')).toBe(auditsBefore);
  });

  test("another tenant's opportunity is refused by the app's tenant filter, not only by RLS", async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    // `admin` is the owner connection (BYPASSRLS): the RLS policy cannot hide b.oppId here, so the
    // `where: { id, tenantId, deletedAt: null }` in assignExpert is the only guard being tested.
    const error = await withTenantOn(admin!, a.tenantId, (tx) =>
      assignExpert(tx, { tenantId: a.tenantId, actorId: a.adminId, userId: a.expertId, target: { kind: 'opportunity', opportunityId: b.oppId } })
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AssignmentRefusedError);
    expect((error as InstanceType<typeof AssignmentRefusedError>).reason).toBe('targetNotFound');
    expect(await admin!.expertAssignment.count({ where: { opportunityId: b.oppId } })).toBe(0);
  });
});

describe('revoke', () => {
  test("another tenant's admin cannot revoke the row (RLS + tenant in the where)", async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const row = await admin!.expertAssignment.findFirstOrThrow({ where: { tenantId: a.tenantId, callId: a.callId, revokedAt: null } });
    expect(await rls(b.tenantId, (tx) => revokeExpertAssignment(tx, { tenantId: b.tenantId, actorId: b.adminId, assignmentId: row.id }))).toBe(false);
    expect((await admin!.expertAssignment.findUniqueOrThrow({ where: { id: row.id } })).revokedAt).toBeNull();
  });

  test('keeps the row as history, closes the access; a second revoke writes nothing', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const row = await admin!.expertAssignment.findFirstOrThrow({ where: { tenantId: a.tenantId, callId: a.callId, revokedAt: null } });
    const now = new Date('2026-12-06T10:00:00Z');
    expect(await rls(a.tenantId, (tx) => revokeExpertAssignment(tx, { tenantId: a.tenantId, actorId: a.adminId, assignmentId: row.id, now }))).toBe(true);
    const after = await admin!.expertAssignment.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.revokedAt?.toISOString()).toBe(now.toISOString());
    expect(after.revokedById).toBe(a.adminId);
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expertId, { callId: a.callId }))).toBe(false);
    expect(await rls(a.tenantId, (tx) => assignedCallIds(tx, a.tenantId, a.expertId))).toEqual([]);
    expect(await auditCount(a.tenantId, 'expert.assignment.revoked')).toBe(1);

    expect(await rls(a.tenantId, (tx) => revokeExpertAssignment(tx, { tenantId: a.tenantId, actorId: a.adminId, assignmentId: row.id }))).toBe(false);
    expect(await auditCount(a.tenantId, 'expert.assignment.revoked')).toBe(1);
  });

  test('after a revoke the same seat can be given again', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rls(a.tenantId, (tx) =>
      assignExpert(tx, { tenantId: a.tenantId, actorId: a.adminId, userId: a.expertId, target: { kind: 'call', callIdentifier: a.callIdentifier } })
    );
    expect(await rls(a.tenantId, (tx) => assignedCallIds(tx, a.tenantId, a.expertId))).toEqual([a.callId]);
  });
});

/**
 * NG-449 O-1: the seat write waits at its last step (after the membership check, before the INSERT)
 * and reports through `onReached`, so a member removal can run in the meantime. Only `expertAssignment.create`
 * is wrapped; everything else goes straight to the transaction.
 */
function pauseBeforeSeatWrite(tx: TenantTx, onReached: () => void, ms: number): TenantTx {
  const bind = (target: object, prop: string | symbol) => {
    const v = Reflect.get(target, prop, target);
    return typeof v === 'function' ? v.bind(target) : v;
  };
  const delegate = new Proxy(tx.expertAssignment, {
    get(target, prop) {
      if (prop !== 'create') return bind(target, prop);
      return async (args: unknown) => {
        onReached();
        await new Promise((resolve) => setTimeout(resolve, ms));
        return (target.create as (a: unknown) => Promise<unknown>).call(target, args);
      };
    },
  });
  return new Proxy(tx, {
    get(target, prop) {
      if (prop === 'expertAssignment') return delegate;
      return bind(target, prop);
    },
  }) as TenantTx;
}

describe('assignment racing a member removal (NG-449 O-1)', () => {
  test('a seat written while the member is being removed does not survive the removal', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const expertId = await user('race-expert');
    const membership = await admin!.membership.create({ data: { tenantId: a.tenantId, userId: expertId, role: 'EXPERT' } });

    let reached!: () => void;
    const seatWriteReached = new Promise<void>((resolve) => (reached = resolve));

    // Assignment: membership read (FOR SHARE in the fixed code), then pauses before the INSERT.
    const assigning = rls(a.tenantId, (tx) =>
      assignExpert(pauseBeforeSeatWrite(tx, reached, 400), {
        tenantId: a.tenantId,
        actorId: a.adminId,
        userId: expertId,
        target: { kind: 'call', callIdentifier: a.callIdentifier },
      })
    );

    // Removal runs the same steps as DELETE /api/team/members/[id] (membership delete, then seat close).
    await seatWriteReached;
    const removing = rls(a.tenantId, async (tx) => {
      const { count } = await tx.membership.deleteMany({
        where: { tenantId: requireId(a.tenantId, 'tenantId'), userId: requireId(expertId, 'expertId') },
      });
      const closed = await revokeAllSeatsOf(tx, {
        tenantId: a.tenantId,
        actorId: a.adminId,
        userId: expertId,
        membershipId: membership.id,
      });
      return { count, closed };
    });

    // The assignment already holds the membership lock when the removal starts, so it commits first;
    // the removal then deletes the membership and closes the seat that was just written.
    const assignedOk = await assigning;
    expect(typeof assignedOk).toBe('string');
    const removal = await removing;
    expect(removal.count).toBe(1);
    expect(removal.closed).toBe(1);

    const live = await admin!.expertAssignment.count({ where: { tenantId: a.tenantId, userId: expertId, revokedAt: null } });
    expect(live).toBe(0);
    expect(await admin!.membership.count({ where: { tenantId: a.tenantId, userId: expertId } })).toBe(0);
    expect(
      await admin!.auditEvent.count({ where: { tenantId: a.tenantId, type: SEATS_REVOKED_ON_REMOVAL, target: membership.id } })
    ).toBe(1);
  });

  test('an assignment started while a removal is uncommitted is refused as notExpert', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const expertId = await user('race-expert-rev');
    const membership = await admin!.membership.create({ data: { tenantId: a.tenantId, userId: expertId, role: 'EXPERT' } });

    // The assignment's membership read is blocked by the removal's row lock (fixed code) or runs
    // straight through (a plain read). Either way the removal stops waiting once one of them is true.
    let assignSettled = false;
    async function assignmentBlockedOrDone(): Promise<boolean> {
      for (let i = 0; i < 60 && !assignSettled; i += 1) {
        const [w] = await rlsClient!.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()
            AND wait_event_type = 'Lock' AND query LIKE '%"Membership"%FOR SHARE%'`;
        if ((w?.n ?? 0) > 0) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    }

    let assigning: Promise<string> | undefined;
    // Removal runs the same steps as DELETE /api/team/members/[id] and starts the assignment while
    // its membership delete and seat close are still uncommitted.
    const removal = await rls(a.tenantId, async (tx) => {
      const { count } = await tx.membership.deleteMany({
        where: { tenantId: requireId(a.tenantId, 'tenantId'), userId: requireId(expertId, 'expertId') },
      });
      const closed = await revokeAllSeatsOf(tx, {
        tenantId: a.tenantId,
        actorId: a.adminId,
        userId: expertId,
        membershipId: membership.id,
      });
      assigning = rls(a.tenantId, (atx) =>
        assignExpert(atx, {
          tenantId: a.tenantId,
          actorId: a.adminId,
          userId: expertId,
          target: { kind: 'call', callIdentifier: a.callIdentifier },
        })
      ).finally(() => {
        assignSettled = true;
      });
      assigning.catch(() => undefined);
      const blocked = await assignmentBlockedOrDone();
      return { count, closed, blocked };
    });
    expect(removal.count).toBe(1);
    expect(removal.closed).toBe(0);

    // After the removal commits, the waiting read finds no membership row and refuses.
    await expect(assigning!).rejects.toMatchObject({ name: 'AssignmentRefusedError', reason: 'notExpert' });
    expect(removal.blocked).toBe(true);

    const live = await admin!.expertAssignment.count({ where: { tenantId: a.tenantId, userId: expertId, revokedAt: null } });
    expect(live).toBe(0);
    expect(await admin!.expertAssignment.count({ where: { tenantId: a.tenantId, userId: expertId } })).toBe(0);
  });
});

describe('eligibility approval switch', () => {
  test('changed, then unchanged; audit only on the change', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const type = 'expert.eligibility_approval.changed';
    expect(await rls(a.tenantId, (tx) => setExpertEligibilityApproval(tx, { tenantId: a.tenantId, actorId: a.adminId, enabled: true }))).toBe('changed');
    expect((await admin!.tenantProfile.findUniqueOrThrow({ where: { tenantId: a.tenantId } })).expertEligibilityApprovalEnabled).toBe(true);
    expect(await rls(a.tenantId, (tx) => setExpertEligibilityApproval(tx, { tenantId: a.tenantId, actorId: a.adminId, enabled: true }))).toBe('unchanged');
    expect(await auditCount(a.tenantId, type)).toBe(1);
    expect(await rls(a.tenantId, (tx) => setExpertEligibilityApproval(tx, { tenantId: a.tenantId, actorId: a.adminId, enabled: false }))).toBe('changed');
    expect(await auditCount(a.tenantId, type)).toBe(2);
    // The other tenant's switch is untouched.
    expect((await admin!.tenantProfile.findUniqueOrThrow({ where: { tenantId: b.tenantId } })).expertEligibilityApprovalEnabled).toBe(false);
  });

  test('a tenant with no profile gets noProfile and no row is invented', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    expect(
      await rls(noProfileTenant, (tx) => setExpertEligibilityApproval(tx, { tenantId: noProfileTenant, actorId: a.adminId, enabled: true }))
    ).toBe('noProfile');
    expect(await admin!.tenantProfile.count({ where: { tenantId: noProfileTenant } })).toBe(0);
  });
});
