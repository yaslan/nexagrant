/**
 * NG-634 — the M0 module gate, with the REAL `assertModuleAccess` and no stub of it.
 *
 * `.live`: needs the Postgres of this worktree (DATABASE_URL, DATABASE_URL_RLS_TEST from `pnpm db:setup`).
 * The only fake is the session source: this worktree has no login, so `auth()` returns a fixed session
 * for the seeded tenant. Everything the gate reads (ModuleState, billing entitlement, withTenant, RLS)
 * and the route handler are the production code.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@prisma/client';
import { createDbClient } from '@/lib/db';
import { envValue } from './helpers/dotenv';
import { requireId } from './helpers/teardown-guard';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

const SUITE = 'm0-module-gate.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng634-${Date.now().toString(36)}`;

/** The session the fake `auth()` returns; set before each test. */
const session = vi.hoisted(() => ({ tenantId: '', userId: '', role: 'TENANT_OWNER' as string }));

vi.mock('@/lib/auth', () => ({
  auth: async () => ({
    user: { id: session.userId },
    tenantId: session.tenantId,
    role: session.role,
    workspaceIds: [],
    isPlatformAdmin: false,
  }),
}));

vi.mock('@/lib/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/db')>();
  const { envValue: readEnv } = await import('./helpers/dotenv');
  const url = readEnv('DATABASE_URL_RLS_TEST');
  if (!url) return real;
  const client = real.createDbClient(url);
  return {
    ...real,
    prisma: client,
    withTenant: <T,>(tenantId: string, cb: Parameters<typeof real.withTenant<T>>[1]) =>
      real.withTenantOn(client, tenantId, cb),
  };
});

let rls: PrismaClient | undefined;
let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let tenantId = '';
let userId = '';

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:setup`.';
    return;
  }
  rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  try {
    await rls.$connect();
    await assertRlsSubjectRole(rls, SUITE);
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  // No ModuleState row for M0 is written: the tenant has never been granted it, so the gate sees OFF.
  const t = await admin.tenant.create({
    data: { name: `${RUN} tenant`, slug: `${RUN}-t`, country: 'TR', kind: 'ORGANIZATION', orgType: 'SME' },
    select: { id: true },
  });
  tenantId = t.id;
  const u = await admin.user.create({
    data: { email: `${RUN}@example.invalid`, name: `${RUN} user` },
    select: { id: true },
  });
  userId = u.id;
  await admin.membership.create({ data: { tenantId, userId, role: 'TENANT_OWNER' } });
  session.tenantId = tenantId;
  session.userId = userId;
  ready = true;
});

afterAll(async () => {
  if (admin && ready) {
    // requireId refuses an empty id, so a failed setup can never turn a delete into a filterless one.
    const tid = requireId(tenantId, 'tenantId');
    const uid = requireId(userId, 'userId');
    await admin.membership.deleteMany({ where: { tenantId: tid } });
    await admin.tenant.deleteMany({ where: { id: tid } });
    await admin.user.deleteMany({ where: { id: uid } });
  }
  await rls?.$disconnect();
  await admin?.$disconnect();
});

const guard = () => {
  if (!ready) return skipReason || 'not ready';
  return false;
};

describe('M0 module gate (real assertModuleAccess, real route, no gate stub)', () => {
  test('assertModuleAccess("M0") refuses a tenant that has no M0 grant', async () => {
    if (guard()) return;
    const { assertModuleAccess, ModuleAccessError } = await import('@/lib/modules/access');
    const err = await assertModuleAccess('M0').then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ModuleAccessError);
    console.log('ASSERT_MODULE_ACCESS_M0', JSON.stringify({ reason: (err as InstanceType<typeof ModuleAccessError>).reason, status: (err as InstanceType<typeof ModuleAccessError>).status }));
  });

  test('GET /api/m0/open-calls answers 403 from the real gate and reads no call', async () => {
    if (guard()) return;
    const { GET } = await import('@/app/api/m0/open-calls/route');
    const response = await GET(new NextRequest('http://127.0.0.1/api/m0/open-calls'));
    const body = (await response.json()) as { error?: string; code?: string; module?: string };
    console.log('ROUTE_M0_CLOSED', response.status, JSON.stringify(body));
    expect(response.status).toBe(403);
    expect(body.error).toBe('forbidden');
    expect(body.module).toBe('M0');
  });
});
