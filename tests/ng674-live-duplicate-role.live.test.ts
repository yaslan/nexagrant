import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-674 (NG-666 Ö-B) — "Reactivate anyway" (`allowLiveDuplicate`) is a choice only a role that may
 * view the live opportunity can make. A role without `view_proposal` (EXPERT here) must not open a
 * second live card in the same call: the refusal stays, names nothing, and writes nothing. The
 * authorized role keeps the override unchanged. On a real database over `fabrika_app`.
 *
 *  - EXPERT with `allowLiveDuplicate: true`: refused, no id in the result, one live card, no write;
 *  - TENANT_OWNER with `allowLiveDuplicate: true`: the second live card is allowed (unchanged);
 *  - at the layer: EXPERT's override is ignored (the layer refuses), TENANT_OWNER's is honored.
 */

const SUITE = 'ng674-live-duplicate-role.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng674-${Date.now().toString(36)}`;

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

type Tenant = { tenantId: string; userId: string; ws1: string };

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
let t1: Tenant;
let topicSeq = 0;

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
  await admin!.moduleState.create({ data: { tenantId: tenant.id, moduleId: 'M5', status: 'ON', changedBy: 'ng674 test' } });
  const user = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: `Yazar ${key}` } });
  users.push(user.id);
  await admin!.membership.create({ data: { tenantId: tenant.id, userId: user.id, role: 'TENANT_OWNER' } });
  const ws1 = await admin!.workspace.create({
    data: { tenantId: tenant.id, name: `${RUN} ${key} A`, slug: `${RUN}-${key}-a` },
    select: { id: true },
  });
  return { tenantId: tenant.id, userId: user.id, ws1: ws1.id };
}

async function addOpp(t: Tenant, topicId: string, status: 'ACTIVE' | 'WITHDRAWN') {
  const opp = await admin!.opportunity.create({
    data: { tenantId: t.tenantId, workspaceId: t.ws1, title: `${RUN} opp`, topicId, status, ownerId: t.userId },
    select: { id: true },
  });
  return opp.id;
}

async function withdraw(t: Tenant, opportunityId: string) {
  const r = await withdrawOpportunity({ tenantId: t.tenantId, userId: t.userId, role: 'TENANT_OWNER' }, opportunityId, {
    reason: 'ng674 test withdraw',
  });
  if (!('decision' in r)) throw new Error(`withdraw refused: ${r.refused}`);
}

async function liveCount(t: Tenant, topicId: string): Promise<number> {
  return admin!.opportunity.count({
    where: { tenantId: t.tenantId, workspaceId: t.ws1, topicId, deletedAt: null, status: { not: 'WITHDRAWN' } },
  });
}

async function statusOf(id: string): Promise<string | undefined> {
  return (await admin!.opportunity.findUnique({ where: { id }, select: { status: true } }))?.status;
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

const it = (name: string, fn: () => Promise<void>) =>
  test(name, async () => {
    if (!ready) {
      console.warn(`[${SUITE}] skipped: ${skipReason}`);
      return;
    }
    await fn();
  });

describe('NG-674: the override needs view_proposal', () => {
  it('EXPERT (no view_proposal) with allowLiveDuplicate: refused, no id, one live card, no write', async () => {
    const topic = freshCall();
    const a = await addOpp(t1, topic, 'ACTIVE');
    await withdraw(t1, a);
    await addOpp(t1, topic, 'ACTIVE');

    session.tenantId = t1.tenantId;
    session.userId = t1.userId;
    session.role = 'EXPERT';
    const res = await actions.reactivateOpportunityAction({
      opportunityId: a,
      reason: 'ng674 expert reactivate',
      allowLiveDuplicate: true,
    });
    expect(res).toEqual({ success: false, error: 'CALL_ALREADY_HAS_LIVE' });
    expect(await liveCount(t1, topic)).toBe(1);
    expect(await statusOf(a)).toBe('WITHDRAWN');
  });

  it('TENANT_OWNER (view_proposal) with allowLiveDuplicate: second live card is allowed (unchanged)', async () => {
    const topic = freshCall();
    const a = await addOpp(t1, topic, 'ACTIVE');
    await withdraw(t1, a);
    await addOpp(t1, topic, 'ACTIVE');

    session.tenantId = t1.tenantId;
    session.userId = t1.userId;
    session.role = 'TENANT_OWNER';
    const res = await actions.reactivateOpportunityAction({
      opportunityId: a,
      reason: 'ng674 owner reactivate',
      allowLiveDuplicate: true,
    });
    expect(res).toEqual({ success: true, status: 'ACTIVE' });
    expect(await liveCount(t1, topic)).toBe(2);
  });

  it('layer: EXPERT override is ignored, TENANT_OWNER override is honored', async () => {
    const topic = freshCall();
    const a = await addOpp(t1, topic, 'ACTIVE');
    await withdraw(t1, a);
    const b = await addOpp(t1, topic, 'ACTIVE');

    const expertRes = await reactivateOpportunity({
      tenantId: t1.tenantId,
      userId: t1.userId,
      role: 'EXPERT',
      opportunityId: a,
      reason: 'ng674 layer expert',
      allowLiveDuplicate: true,
    });
    expect(expertRes).toEqual({ refused: 'CALL_ALREADY_HAS_LIVE', existingOpportunityId: b });
    expect(await liveCount(t1, topic)).toBe(1);

    const ownerRes = await reactivateOpportunity({
      tenantId: t1.tenantId,
      userId: t1.userId,
      role: 'TENANT_OWNER',
      opportunityId: a,
      reason: 'ng674 layer owner',
      allowLiveDuplicate: true,
    });
    expect(ownerRes).toMatchObject({ status: 'ACTIVE' });
    expect(await liveCount(t1, topic)).toBe(2);
  });
});
