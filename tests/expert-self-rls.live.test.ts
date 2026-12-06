import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';
import { createDbClient, withTenantOn, type TenantTx } from '@/lib/db';

/**
 * NG-432 (Uzman, S2) — the expert_self policies on a real database, over `fabrika_app`
 * (NOBYPASSRLS, asserted). Every read here is a raw Prisma read with NO application check
 * (no isAssigned, no passesExpertOpportunityGate): what comes back is what the database lets
 * through. The control in each case is the same read without `userId` (S1 behaviour: tenant
 * isolation only), which returns the rows the policy hides.
 *
 *  - an EXPERT session reads only its own ExpertAssignment rows, and only the Opportunity and
 *    Proposal rows it holds a live opportunity seat on;
 *  - it cannot write another expert's assignment row (0 rows);
 *  - a revoked seat opens nothing; a role change (EXPERT → MEMBER) removes the narrowing;
 *  - an OWNER session that names its user, and a session that names no user, are not narrowed;
 *  - tenant isolation is not loosened: B's rows stay at 0 for A's expert and A's owner.
 *
 * `.live`: needs Postgres, `pnpm db:setup` (rls.sql + add-expert-self-rls.sql) and `pnpm db:rls-role`.
 */

const SUITE = 'expert-self-rls.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng432-${Date.now().toString(36)}`;

let rlsClient: PrismaClient | undefined;
let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
const programmes: string[] = [];

type Fx = {
  tenantId: string;
  ownerId: string;
  expertId: string;
  expert2Id: string;
  /** expert holds a live seat on oppMine; expert2 on oppOther; nobody on oppFree. */
  oppMine: string;
  oppOther: string;
  oppFree: string;
  propMine: string;
  propOther: string;
  propFree: string;
  /** expert2's opportunity seat row on oppOther. */
  seatOther: string;
};
let a: Fx;
let b: Fx;

function as<T>(tenantId: string, userId: string | undefined, cb: (tx: TenantTx) => Promise<T>): Promise<T> {
  return withTenantOn(rlsClient!, tenantId, cb, userId === undefined ? undefined : { userId });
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
  const programmeId = `${RUN}-${key}-pr`;
  await admin!.programme.create({ data: { id: programmeId, name: key, sourceKey: `${RUN}-${key}` } });
  programmes.push(programmeId);
  const call = await admin!.call.create({ data: { programmeId, callIdentifier: `${RUN}-${key}-c`, title: key } });
  const topic = await admin!.topic.create({ data: { callId: call.id, identifier: `${RUN}-${key}-t`, title: key, deadlines: [] } });
  const opp = async (title: string) =>
    (await admin!.opportunity.create({ data: { tenantId: tenant.id, workspaceId: workspace.id, title, topicId: topic.id } })).id;
  const oppMine = await opp(`${key}-mine`);
  const oppOther = await opp(`${key}-other`);
  const oppFree = await opp(`${key}-free`);
  const prop = async (opportunityId: string) =>
    (await admin!.proposal.create({ data: { tenantId: tenant.id, opportunityId } })).id;
  const ownerId = await user(`${key}-owner`);
  const expertId = await user(`${key}-expert`);
  const expert2Id = await user(`${key}-expert2`);
  await admin!.membership.create({ data: { tenantId: tenant.id, userId: ownerId, role: 'TENANT_OWNER' } });
  await admin!.membership.create({ data: { tenantId: tenant.id, userId: expertId, role: 'EXPERT' } });
  await admin!.membership.create({ data: { tenantId: tenant.id, userId: expert2Id, role: 'EXPERT' } });
  await admin!.expertAssignment.create({ data: { tenantId: tenant.id, userId: expertId, opportunityId: oppMine } });
  await admin!.expertAssignment.create({ data: { tenantId: tenant.id, userId: expertId, callId: call.id } });
  const seatOther = await admin!.expertAssignment.create({
    data: { tenantId: tenant.id, userId: expert2Id, opportunityId: oppOther },
  });
  return {
    tenantId: tenant.id,
    ownerId,
    expertId,
    expert2Id,
    oppMine,
    oppOther,
    oppFree,
    propMine: await prop(oppMine),
    propOther: await prop(oppOther),
    propFree: await prop(oppFree),
    seatOther: seatOther.id,
  };
}

/** What a tenant transaction can see of fixture `f`, with no application check at all. */
async function seen(tx: TenantTx, f: Fx) {
  const seats = await tx.expertAssignment.findMany({ where: { tenantId: f.tenantId }, select: { userId: true } });
  const opps = await tx.opportunity.findMany({ where: { tenantId: f.tenantId }, select: { id: true } });
  const props = await tx.proposal.findMany({ where: { tenantId: f.tenantId }, select: { id: true } });
  return {
    seatUsers: [...new Set(seats.map((s) => s.userId))].sort(),
    opps: opps.map((o) => o.id).sort(),
    props: props.map((p) => p.id).sort(),
  };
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
  await rlsClient?.$disconnect();
});

describe('the policies exist as written', () => {
  test('three RESTRICTIVE expert_self policies, FOR ALL', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const rows = await admin!.$queryRaw<{ tablename: string; permissive: string; cmd: string }[]>`
      select tablename, permissive, cmd from pg_policies
       where schemaname = 'public' and policyname = 'expert_self' order by tablename`;
    expect(rows).toEqual([
      { tablename: 'ExpertAssignment', permissive: 'RESTRICTIVE', cmd: 'ALL' },
      { tablename: 'Opportunity', permissive: 'RESTRICTIVE', cmd: 'ALL' },
      { tablename: 'Proposal', permissive: 'RESTRICTIVE', cmd: 'ALL' },
    ]);
  });
});

describe('an EXPERT session, with the application check switched off, is narrowed by the database', () => {
  test('control: without app.user_id the tenant transaction reads every expert row of the tenant (S1)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const v = await as(a.tenantId, undefined, (tx) => seen(tx, a));
    expect(v.seatUsers).toEqual([a.expertId, a.expert2Id].sort());
    expect(v.opps).toEqual([a.oppMine, a.oppOther, a.oppFree].sort());
    expect(v.props).toEqual([a.propMine, a.propOther, a.propFree].sort());
  });

  test('with app.user_id = the expert: only its own seats, its seated opportunity and that proposal', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const v = await as(a.tenantId, a.expertId, (tx) => seen(tx, a));
    expect(v.seatUsers).toEqual([a.expertId]);
    expect(v.opps).toEqual([a.oppMine]);
    expect(v.props).toEqual([a.propMine]);
  });

  test('the panel read without passesExpertOpportunityGate: an unassigned opportunity and its proposal are null', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    // The two reads of evaluations/panel/page.tsx, minus the gate that normally runs first.
    const found = await as(a.tenantId, a.expertId, async (tx) => ({
      opportunity: await tx.opportunity.findFirst({ where: { id: a.oppOther, tenantId: a.tenantId }, select: { id: true } }),
      proposal: await tx.proposal.findFirst({ where: { opportunityId: a.oppOther, tenantId: a.tenantId }, select: { id: true } }),
      byId: await tx.opportunity.findUnique({ where: { id: a.oppFree }, select: { id: true } }),
    }));
    expect(found).toEqual({ opportunity: null, proposal: null, byId: null });
  });

  test('the expert cannot write another expert’s seat or an unassigned opportunity (0 rows)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const touched = await as(a.tenantId, a.expertId, async (tx) => ({
      seat: await tx.$executeRaw`UPDATE "ExpertAssignment" SET "eligibilityNote" = 'ng432' WHERE id = ${a.seatOther}`,
      opp: await tx.$executeRaw`UPDATE "Opportunity" SET title = 'ng432' WHERE id = ${a.oppOther}`,
    }));
    expect(touched).toEqual({ seat: 0, opp: 0 });
    const after = await admin!.expertAssignment.findUniqueOrThrow({ where: { id: a.seatOther }, select: { eligibilityNote: true } });
    expect(after.eligibilityNote).toBeNull();
  });

  test('the expert cannot insert a seat for someone else', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await expect(
      as(a.tenantId, a.expertId, (tx) =>
        tx.expertAssignment.create({ data: { tenantId: a.tenantId, userId: a.expert2Id, opportunityId: a.oppFree } })
      )
    ).rejects.toThrow(/row-level security/i);
  });
});

describe('other sessions are not narrowed', () => {
  test('an OWNER that names its user reads every row of its tenant', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const v = await as(a.tenantId, a.ownerId, (tx) => seen(tx, a));
    expect(v.seatUsers).toEqual([a.expertId, a.expert2Id].sort());
    expect(v.opps).toHaveLength(3);
    expect(v.props).toHaveLength(3);
  });

  test('tenant isolation is not loosened: A’s expert and A’s owner read none of B’s rows', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    for (const uid of [a.expertId, a.ownerId, undefined]) {
      const v = await as(a.tenantId, uid, (tx) => seen(tx, b));
      expect(v, String(uid)).toEqual({ seatUsers: [], opps: [], props: [] });
    }
    // B's expert naming itself in A's tenant context is no member there: tenant isolation alone, 0 B rows.
    const cross = await as(a.tenantId, b.expertId, (tx) => seen(tx, b));
    expect(cross).toEqual({ seatUsers: [], opps: [], props: [] });
  });
});

describe('the grant follows the seat and the role', () => {
  test('a revoked seat opens nothing; the revoked row itself stays visible to its owner', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const seat = await admin!.expertAssignment.findFirstOrThrow({
      where: { tenantId: b.tenantId, userId: b.expertId, opportunityId: b.oppMine },
      select: { id: true },
    });
    await admin!.expertAssignment.update({ where: { id: seat.id }, data: { revokedAt: new Date() } });
    const v = await as(b.tenantId, b.expertId, (tx) => seen(tx, b));
    expect(v.opps).toEqual([]);
    expect(v.props).toEqual([]);
    expect(v.seatUsers).toEqual([b.expertId]);
  });

  test('EXPERT → MEMBER: the narrowing is gone (a MEMBER is not an expert session)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await admin!.membership.update({
      where: { tenantId_userId: { tenantId: b.tenantId, userId: b.expert2Id } },
      data: { role: 'MEMBER' },
    });
    const v = await as(b.tenantId, b.expert2Id, (tx) => seen(tx, b));
    expect(v.opps).toHaveLength(3);
    expect(v.seatUsers).toEqual([b.expertId, b.expert2Id].sort());
  });
});
