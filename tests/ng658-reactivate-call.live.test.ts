import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { raceBehindCallLock } from './helpers/call-lock';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-658 B-1 (PR 703 inceleme) — reactivating a withdrawn opportunity whose call already has another
 * live opportunity. On a real database over `fabrika_app` (NOBYPASSRLS, asserted).
 *
 * Before the fix, the reactivation wrote a second live opportunity for the same call (the repro:
 * "expected 2 to be 1"). Now it takes the call button's advisory lock and refuses with
 * CALL_ALREADY_HAS_LIVE, naming the live one, unless the user confirmed with `allowLiveDuplicate`.
 *
 *  - refused while a live opportunity for the call exists; the refusal names that opportunity and
 *    writes nothing (status and decision log unchanged);
 *  - with the confirmation flag, the second live opportunity is allowed;
 *  - an opportunity with no call is not checked;
 *  - the call button and a reactivation at the same time: one live opportunity;
 *  - two reactivations at the same time: one moves, the other is refused;
 *  - another workspace or another tenant with a live opportunity for the same call does not block;
 *  - the refusal names only an opportunity of the same tenant and workspace.
 */

const SUITE = 'ng658-reactivate-call.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng658b-${Date.now().toString(36)}`;

const state = vi.hoisted(() => ({ rls: undefined as PrismaClient | undefined }));
const session = vi.hoisted(() => ({ tenantId: '', userId: '', role: 'TENANT_OWNER' }));
vi.mock('@/lib/auth', () => ({
  auth: async () => ({ user: { id: session.userId }, tenantId: session.tenantId, role: session.role }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@/lib/scoring/g0-compute', () => ({ rescoreOpportunityG0: async () => null }));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
  };
});

const { createDbClient } = await import('@/lib/db');
const actions = await import('@/app/[locale]/(app)/[workspace]/pipeline/actions');
const { reactivateOpportunity, withdrawOpportunity } = await import('@/lib/k5-pipeline/withdrawal');

type Tenant = { tenantId: string; userId: string; ws1: string; ws1Slug: string; ws2: string; ws2Slug: string };

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
let t1: Tenant;
let t2: Tenant;
let topicSeq = 0;

/** A fresh call reference per test, so tests never see each other's rows. */
function freshCall(): string {
  topicSeq += 1;
  return `${RUN}-call-${topicSeq}`;
}

async function makeTenant(key: string): Promise<Tenant> {
  const tenant = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(tenant.id);
  await admin!.moduleState.create({ data: { tenantId: tenant.id, moduleId: 'M5', status: 'ON', changedBy: 'ng658 test' } });
  const user = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: `Yazar ${key}` } });
  users.push(user.id);
  await admin!.membership.create({ data: { tenantId: tenant.id, userId: user.id, role: 'TENANT_OWNER' } });
  const ws1Slug = `${RUN}-${key}-a`;
  const ws2Slug = `${RUN}-${key}-b`;
  const ws1 = await admin!.workspace.create({ data: { tenantId: tenant.id, name: `${RUN} ${key} A`, slug: ws1Slug }, select: { id: true } });
  const ws2 = await admin!.workspace.create({ data: { tenantId: tenant.id, name: `${RUN} ${key} B`, slug: ws2Slug }, select: { id: true } });
  return { tenantId: tenant.id, userId: user.id, ws1: ws1.id, ws1Slug, ws2: ws2.id, ws2Slug };
}

async function addOpp(t: Tenant, workspaceId: string, topicId: string | null, status: 'ACTIVE' | 'WITHDRAWN') {
  const opp = await admin!.opportunity.create({
    data: { tenantId: t.tenantId, workspaceId, title: `${RUN} opp`, topicId, status, ownerId: t.userId },
    select: { id: true },
  });
  return opp.id;
}

/** Withdraw an ACTIVE opportunity through the real layer, so the decision log reads as in production. */
async function withdraw(t: Tenant, opportunityId: string) {
  const r = await withdrawOpportunity({ tenantId: t.tenantId, userId: t.userId, role: 'TENANT_OWNER' }, opportunityId, {
    reason: 'ng658 test withdraw',
  });
  if (!('decision' in r)) throw new Error(`withdraw refused: ${r.refused}`);
}

function reactivate(t: Tenant, opportunityId: string, allowLiveDuplicate?: boolean) {
  return reactivateOpportunity({
    tenantId: t.tenantId,
    userId: t.userId,
    role: 'TENANT_OWNER',
    opportunityId,
    reason: 'ng658 test reactivate',
    allowLiveDuplicate,
  });
}

/** Live = not deleted and not withdrawn, in this workspace, for this call. */
async function liveCount(t: Tenant, workspaceId: string, topicId: string): Promise<number> {
  return admin!.opportunity.count({
    where: { tenantId: t.tenantId, workspaceId, topicId, deletedAt: null, status: { not: 'WITHDRAWN' } },
  });
}

async function reactivateDecisions(t: Tenant, opportunityId: string): Promise<number> {
  return admin!.decisionLog.count({ where: { tenantId: t.tenantId, opportunityId, kind: 'REACTIVATE' } });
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
  t1 = await makeTenant('one');
  t2 = await makeTenant('two');
  ready = true;
});

afterAll(async () => {
  if (admin) {
    await admin.auditEvent.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } });
    await admin.workspace.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } });
    await admin.tenant.deleteMany({ where: { id: { in: presentIds(tenants) } } });
    await admin.user.deleteMany({ where: { id: { in: presentIds(users) } } });
    await admin.$disconnect();
  }
  await state.rls?.$disconnect();
});

/** Skips (with the reason in the log) when no database is configured; CI fails instead (skipOrFailInCi). */
const it = (name: string, fn: () => Promise<void>) =>
  test(name, async () => {
    if (!ready) {
      console.warn(`[${SUITE}] skipped: ${skipReason}`);
      return;
    }
    await fn();
  });

describe('B-1: reactivation while the call already has a live opportunity', () => {
  it('refuses with CALL_ALREADY_HAS_LIVE, names the live one, and writes nothing', async () => {
    const topic = freshCall();
    const a = await addOpp(t1, t1.ws1, topic, 'ACTIVE');
    await withdraw(t1, a);
    const b = await addOpp(t1, t1.ws1, topic, 'ACTIVE');

    const res = await reactivate(t1, a);
    expect(res).toEqual({ refused: 'CALL_ALREADY_HAS_LIVE', existingOpportunityId: b });
    expect(await liveCount(t1, t1.ws1, topic)).toBe(1);
    expect((await admin!.opportunity.findUnique({ where: { id: a }, select: { status: true } }))?.status).toBe('WITHDRAWN');
    expect(await reactivateDecisions(t1, a)).toBe(0);
  });

  it('with the confirmation flag the second live opportunity is allowed', async () => {
    const topic = freshCall();
    const a = await addOpp(t1, t1.ws1, topic, 'ACTIVE');
    await withdraw(t1, a);
    await addOpp(t1, t1.ws1, topic, 'ACTIVE');

    const res = await reactivate(t1, a, true);
    expect(res).toMatchObject({ status: 'ACTIVE' });
    expect(await liveCount(t1, t1.ws1, topic)).toBe(2);
    expect(await reactivateDecisions(t1, a)).toBe(1);
  });

  it('an opportunity with no call is not checked', async () => {
    const a = await addOpp(t1, t1.ws1, null, 'ACTIVE');
    await withdraw(t1, a);
    await addOpp(t1, t1.ws1, null, 'ACTIVE');

    const res = await reactivate(t1, a);
    expect(res).toMatchObject({ status: 'ACTIVE' });
  });

  it('the call button and a reactivation at the same time leave one live opportunity', async () => {
    const topic = freshCall();
    const a = await addOpp(t1, t1.ws1, topic, 'ACTIVE');
    await withdraw(t1, a);
    session.tenantId = t1.tenantId;
    session.userId = t1.userId;
    session.role = 'TENANT_OWNER';

    const answers = await raceBehindCallLock<object>(admin!, { workspaceId: t1.ws1, ref: topic }, [
      () => reactivate(t1, a),
      () => actions.createOpportunity({ workspaceSlug: t1.ws1Slug, title: 'Race', topicId: topic, fromCall: true }),
    ]);
    // Both had to wait for the call lock: without it a request finishes while the test holds the lock.
    expect(answers.map((r) => r.waited)).toEqual([true, true]);
    const [reac, btn] = answers.map((r) => r.result);
    expect(await liveCount(t1, t1.ws1, topic)).toBe(1);
    // Exactly one of the two wins; the other gets its refusal, never a second row.
    expect([reac, btn].filter((r) => 'decision' in r! || ('success' in r! && r.success === true))).toHaveLength(1);
  });

  it('two reactivations at the same time: one moves, the other is refused', async () => {
    const topic = freshCall();
    const a = await addOpp(t1, t1.ws1, topic, 'ACTIVE');
    await withdraw(t1, a);
    const b = await addOpp(t1, t1.ws1, topic, 'ACTIVE');
    await withdraw(t1, b);

    const answers = await raceBehindCallLock(admin!, { workspaceId: t1.ws1, ref: topic }, [
      () => reactivate(t1, a),
      () => reactivate(t1, b),
    ]);
    expect(answers.map((r) => r.waited)).toEqual([true, true]);
    const results = answers.map((r) => r.result);
    expect(results.filter((r) => 'decision' in r)).toHaveLength(1);
    expect(results.filter((r) => 'refused' in r)).toEqual([
      { refused: 'CALL_ALREADY_HAS_LIVE', existingOpportunityId: 'decision' in results[0]! ? a : b },
    ]);
    expect(await liveCount(t1, t1.ws1, topic)).toBe(1);
  });

  it('another workspace or another tenant with a live opportunity for the same call does not block', async () => {
    const topic = freshCall();
    const a = await addOpp(t1, t1.ws1, topic, 'ACTIVE');
    await withdraw(t1, a);
    // Same call, live, in the same tenant but another workspace; and in another tenant entirely.
    const otherWs = await addOpp(t1, t1.ws2, topic, 'ACTIVE');
    const otherTenant = await addOpp(t2, t2.ws1, topic, 'ACTIVE');

    const res = await reactivate(t1, a);
    expect(res).toMatchObject({ status: 'ACTIVE' });
    expect(await liveCount(t1, t1.ws1, topic)).toBe(1);
    expect(await liveCount(t1, t1.ws2, topic)).toBe(1);
    expect(otherWs).not.toBe(a);
    expect(otherTenant).not.toBe(a);
  });

  it('the refusal names only an opportunity of the same tenant and workspace', async () => {
    const topic = freshCall();
    const a = await addOpp(t1, t1.ws1, topic, 'ACTIVE');
    await withdraw(t1, a);
    const sameWs = await addOpp(t1, t1.ws1, topic, 'ACTIVE');
    const foreignWs = await addOpp(t1, t1.ws2, topic, 'ACTIVE');
    const foreignTenant = await addOpp(t2, t2.ws1, topic, 'ACTIVE');

    const res = await reactivate(t1, a);
    expect(res).toEqual({ refused: 'CALL_ALREADY_HAS_LIVE', existingOpportunityId: sameWs });
    expect([foreignWs, foreignTenant]).not.toContain((res as { existingOpportunityId: string }).existingOpportunityId);
  });
});
