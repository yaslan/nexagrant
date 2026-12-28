import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';
import type { TenantTx } from '@/lib/db';

/**
 * NG-449 (NG-439 O-1) — removing an EXPERT member closes that person's live expert seats, and a
 * later re-invite as EXPERT does not bring them back. Real database over `fabrika_app`
 * (NOBYPASSRLS, asserted). Only the session (`auth()`) is replaced; the DELETE route runs for real.
 *
 *  - removing an EXPERT member: the live seat gets revokedAt + revokedById (the admin), one audit
 *    row `expert.assignment.revoked_on_member_removal` against the membership id with count 1, and
 *    the audit carries no name or e-mail;
 *  - the same person re-added as EXPERT: isAssigned is false, the seat is not listed as live;
 *  - another tenant where the same person is also an EXPERT keeps its seat and gets no audit row;
 *  - a member without seats: the removal writes no seat audit row;
 *  - the orphan listing: a live seat whose holder has no EXPERT membership comes back isActiveExpert=false;
 *  - the one-time cleanup (revoke-orphan-expert-seats.sql): closes orphan live rows only, keeps a
 *    live EXPERT's row, and a second run changes nothing in this file's tenant, also when another
 *    connection commits a new orphan elsewhere in between (NG-633). Run inside a transaction that is
 *    rolled back, so the shared test database keeps its other rows.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'expert-seat-member-removal.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng449-${Date.now().toString(36)}`;
const SEAT_AUDIT = 'expert.assignment.revoked_on_member_removal';

const state = vi.hoisted(() => ({
  rls: undefined as PrismaClient | undefined,
  session: null as null | Record<string, unknown>,
}));

vi.mock('@/lib/auth', () => ({ auth: async () => state.session }));
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
  };
});

const removeMember = await import('@/app/api/team/members/[id]/route');
const { withTenantOn, createDbClient } = await import('@/lib/db');
const { isAssigned } = await import('@/lib/expert-assignment/server/access');
const { listLiveAssignments } = await import('@/lib/expert-assignment/server/admin');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
const programmes: string[] = [];

interface Tn {
  tenantId: string;
  owner: { userId: string; membershipId: string };
  expert: { userId: string; membershipId: string };
  member: { userId: string; membershipId: string };
  callId: string;
  expertSeatId: string;
}
let a: Tn;
let b: Tn;
let expertInBoth: string;

async function person(tenantId: string, role: 'TENANT_OWNER' | 'EXPERT' | 'MEMBER', n: string) {
  const u = await admin!.user.create({ data: { email: `${RUN}-${n}-${tenantId.slice(-4)}@example.com`, name: `${n} name` } });
  users.push(u.id);
  const m = await admin!.membership.create({ data: { tenantId, userId: u.id, role } });
  return { userId: u.id, membershipId: m.id };
}

async function call(key: string): Promise<string> {
  const programmeId = `${RUN}-${key}-pr`;
  await admin!.programme.create({ data: { id: programmeId, name: key, sourceKey: `${RUN}-${key}` } });
  programmes.push(programmeId);
  const c = await admin!.call.create({ data: { programmeId, callIdentifier: `${RUN}-${key}-c`, title: `${key} call` } });
  return c.id;
}

async function makeTenant(key: string, callId: string): Promise<Tn> {
  const t = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(t.id);
  const owner = await person(t.id, 'TENANT_OWNER', `${key}-owner`);
  const expert = await person(t.id, 'EXPERT', `${key}-expert`);
  const member = await person(t.id, 'MEMBER', `${key}-member`);
  const seat = await admin!.expertAssignment.create({
    data: { tenantId: t.id, userId: expert.userId, callId, assignedById: owner.userId },
    select: { id: true },
  });
  return { tenantId: t.id, owner, expert, member, callId, expertSeatId: seat.id };
}

function asOwner(ctx: Tn) {
  state.session = { user: { id: ctx.owner.userId, email: 'x@example.com' }, tenantId: ctx.tenantId, role: 'TENANT_OWNER', workspaceIds: [] };
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const del = (membershipId: string) =>
  removeMember.DELETE(new Request('http://localhost/x', { method: 'DELETE' }), params(membershipId));

const rls = <T>(tenantId: string, cb: (tx: TenantTx) => Promise<T>) => withTenantOn(state.rls!, tenantId, cb);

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
  const callA = await call('a');
  const callB = await call('b');
  a = await makeTenant('a', callA);
  b = await makeTenant('b', callB);
  // The same person is an EXPERT in both tenants, with a seat in each.
  expertInBoth = a.expert.userId;
  await admin.membership.create({ data: { tenantId: b.tenantId, userId: expertInBoth, role: 'EXPERT' } });
  await admin.expertAssignment.create({ data: { tenantId: b.tenantId, userId: expertInBoth, callId: callB, assignedById: b.owner.userId } });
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
  await state.rls?.$disconnect();
});

describe('removing an EXPERT member closes the seat', () => {
  test('the live seat is revoked by the admin, with one audit row against the membership', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    asOwner(a);
    const res = await del(a.expert.membershipId);
    expect(res.status).toBe(200);

    const seat = await admin!.expertAssignment.findUniqueOrThrow({ where: { id: a.expertSeatId } });
    expect(seat.revokedAt).not.toBeNull();
    expect(seat.revokedById).toBe(a.owner.userId);

    const audits = await admin!.auditEvent.findMany({ where: { tenantId: a.tenantId, type: SEAT_AUDIT } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ target: a.expert.membershipId, actorId: a.owner.userId, data: { count: 1 } });
    // The audit names the membership and the count, never the person.
    expect(JSON.stringify(audits[0])).not.toContain('example.com');
  });

  test('re-adding the same person as EXPERT does not bring the seat back', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const again = await admin!.membership.create({ data: { tenantId: a.tenantId, userId: a.expert.userId, role: 'EXPERT' } });
    expect(again.role).toBe('EXPERT');
    expect(await rls(a.tenantId, (tx) => isAssigned(tx, a.tenantId, a.expert.userId, { callId: a.callId }))).toBe(false);
    expect(await rls(a.tenantId, (tx) => listLiveAssignments(tx, a.tenantId))).toEqual([]);
  });

  test('another tenant where the person is still an EXPERT keeps its seat, with no audit there', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const seatB = await admin!.expertAssignment.findFirstOrThrow({ where: { tenantId: b.tenantId, userId: expertInBoth } });
    expect(seatB.revokedAt).toBeNull();
    expect(await rls(b.tenantId, (tx) => isAssigned(tx, b.tenantId, expertInBoth, { callId: b.callId }))).toBe(true);
    expect(await admin!.auditEvent.count({ where: { tenantId: b.tenantId, type: SEAT_AUDIT } })).toBe(0);
  });

  test('a removed member without seats writes no seat audit row', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    asOwner(a);
    expect((await del(a.member.membershipId)).status).toBe(200);
    expect(await admin!.auditEvent.count({ where: { tenantId: a.tenantId, type: SEAT_AUDIT } })).toBe(1);
  });
});

describe('the admin listing marks an inactive holder', () => {
  test('a live seat whose holder has no EXPERT membership is listed as inactive', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    // Simulate a pre-NG-449 orphan: the membership is gone, the seat row is still live.
    const orphan = await person(b.tenantId, 'MEMBER', 'orphan');
    const seat = await admin!.expertAssignment.create({
      data: { tenantId: b.tenantId, userId: orphan.userId, callId: b.callId, assignedById: b.owner.userId },
      select: { id: true },
    });
    const rows = await rls(b.tenantId, (tx) => listLiveAssignments(tx, b.tenantId));
    const row = rows.find((r) => r.id === seat.id);
    expect(row?.isActiveExpert).toBe(false);
    const active = rows.find((r) => r.userId === expertInBoth);
    expect(active?.isActiveExpert).toBe(true);
  });
});

describe('the one-time cleanup (revoke-orphan-expert-seats.sql)', () => {
  test('closes orphan live rows, keeps a live EXPERT row, and a second run changes nothing', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const sql = readFileSync(join(process.cwd(), 'prisma/migrations/revoke-orphan-expert-seats.sql'), 'utf8');
    const orphan = await person(a.tenantId, 'MEMBER', 'cleanup-orphan');
    const orphanSeat = await admin!.expertAssignment.create({
      data: { tenantId: a.tenantId, userId: orphan.userId, callId: a.callId, assignedById: a.owner.userId },
      select: { id: true },
    });
    const liveExpert = await person(a.tenantId, 'EXPERT', 'cleanup-live-expert');
    const liveSeat = await admin!.expertAssignment.create({
      data: { tenantId: a.tenantId, userId: liveExpert.userId, callId: a.callId, assignedById: a.owner.userId },
      select: { id: true },
    });

    // NG-633: another suite can commit an orphan between the two runs (expert-self-rls.live demotes a
    // seated EXPERT), and the whole-table UPDATE then rightly closes it. Committed here on purpose, from
    // another connection, so the race is part of every run.
    const lateOrphan = await person(b.tenantId, 'MEMBER', 'cleanup-late-orphan');

    let first = -1;
    let second = -1;
    let afterFirst: unknown[] = [];
    let afterSecond: unknown[] = [];
    let closedOrphan: { revokedAt: Date | null; revokedById: string | null } | undefined;
    let keptLive: { revokedAt: Date | null } | undefined;
    // Roll the whole run back: other suites share this database.
    const ROLLBACK = 'rollback-cleanup';
    await expect(
      admin!.$transaction(async (tx) => {
        // ctid is the row version: any UPDATE moves it, even one that writes the same now() again.
        const ownRows = () =>
          tx.$queryRaw<unknown[]>`SELECT id, ctid::text AS version, "revokedAt" FROM "ExpertAssignment" WHERE "tenantId" = ${a.tenantId} ORDER BY id`;
        first = await tx.$executeRawUnsafe(sql);
        afterFirst = await ownRows();
        await admin!.expertAssignment.create({
          data: { tenantId: b.tenantId, userId: lateOrphan.userId, callId: b.callId, assignedById: b.owner.userId },
        });
        second = await tx.$executeRawUnsafe(sql);
        afterSecond = await ownRows();
        closedOrphan = await tx.expertAssignment.findUnique({ where: { id: orphanSeat.id }, select: { revokedAt: true, revokedById: true } }) ?? undefined;
        keptLive = (await tx.expertAssignment.findUnique({ where: { id: liveSeat.id }, select: { revokedAt: true } })) ?? undefined;
        throw new Error(ROLLBACK);
      })
    ).rejects.toThrow(ROLLBACK);

    expect(first).toBeGreaterThanOrEqual(1);
    // The late orphan was really there for the second run; nothing it had already settled was touched.
    expect(second).toBeGreaterThanOrEqual(1);
    expect(afterFirst.length).toBeGreaterThanOrEqual(2);
    expect(afterSecond).toEqual(afterFirst);
    expect(closedOrphan?.revokedAt).toBeInstanceOf(Date);
    expect(closedOrphan?.revokedById).toBeNull();
    expect(keptLive?.revokedAt).toBeNull();
    // Rolled back: the orphan seat is live again outside the transaction.
    expect((await admin!.expertAssignment.findUniqueOrThrow({ where: { id: orphanSeat.id } })).revokedAt).toBeNull();
  });
});
