import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Role, type PrismaClient } from '@prisma/client';
import { createDbClient } from '@/lib/db';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

/**
 * NG-623 — M18 add-on grant, against the real database (sync and read side only; option C).
 *
 * What a mocked delegate cannot show:
 *   - a tenant without the `addon_m18` AddOn row does not get M18 at ON;
 *   - an active `addon_m18` AddOn row on a live subscription opens M18 at ON, for that tenant only;
 *   - an ended AddOn row (what a cancellation writes) closes it again, and the row stays;
 *   - DEV and PILOT behave exactly as before, with or without the grant;
 *   - the catalogue row for `addon_m18` has no price and no Stripe price, so no Stripe item can
 *     match it and no AddOn row is written by the sync: the sale is closed.
 *
 * The code under test reads over the RLS-subject role (`withTenant` is pointed at it); fixtures
 * are written over the owner connection.
 */

const SUITE = 'm18-addon-grant.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng623-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const ADDON_SKU = 'addon_m18';

const state = vi.hoisted(() => ({ rls: undefined as PrismaClient | undefined }));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
  };
});

const { withTenant } = await import('@/lib/db');
const { getEntitlements } = await import('@/lib/billing');
const { decideModuleAccess } = await import('@/lib/modules/tenant-access');

const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
const admin: PrismaClient | undefined = ADMIN_URL ? createDbClient(ADMIN_URL) : undefined;
const rls: PrismaClient | undefined = rlsUrl ? createDbClient(rlsUrl) : undefined;
state.rls = rls;

const reachable =
  admin !== undefined &&
  rls !== undefined &&
  (await Promise.all([admin.$queryRaw`SELECT 1`, rls.$queryRaw`SELECT 1`])
    .then(() => true)
    .catch(() => false));
if (!reachable) skipOrFailInCi(SUITE, 'Postgres or the RLS-subject role is unreachable');
else await assertRlsSubjectRole(rls!, SUITE);

const T = {
  plain: `${RUN}-plain`,
  granted: `${RUN}-granted`,
  ended: `${RUN}-ended`,
};
const ALL = Object.values(T);
const owner = { role: Role.TENANT_OWNER, isPlatformAdmin: false };
const staff = { role: Role.MEMBER, isPlatformAdmin: true };
const member = { role: Role.MEMBER, isPlatformAdmin: false };
const entitlements = (tenantId: string) => withTenant(tenantId, (tx) => getEntitlements(tenantId, tx));

describe.skipIf(!reachable)('M18 add-on grant (live)', () => {
  beforeAll(async () => {
    const db = admin!;
    await db.tenant.createMany({
      data: ALL.map((id) => ({ id, name: id, slug: id, country: 'TR' })),
    });
    await db.subscription.createMany({
      data: ALL.map((tenantId) => ({ tenantId, planId: 'pro', status: 'ACTIVE' })),
    });
    await db.addOn.create({ data: { tenantId: T.granted, sku: ADDON_SKU } });
    await db.addOn.create({ data: { tenantId: T.ended, sku: ADDON_SKU, endedAt: new Date(Date.now() - 60_000) } });
  });

  afterAll(async () => {
    const db = admin!;
    for (const id of presentIds(ALL)) {
      await db.addOn.deleteMany({ where: { tenantId: requireId(id, 'tenantId') } });
      await db.subscription.deleteMany({ where: { tenantId: requireId(id, 'tenantId') } });
      await db.tenant.deleteMany({ where: { id: requireId(id, 'tenant.id') } });
    }
    await Promise.all([admin?.$disconnect(), rls?.$disconnect()]);
  });

  it('the sale is closed: addon_m18 has no price and no Stripe price', async () => {
    const row = await admin!.addOnCatalog.findUnique({ where: { sku: ADDON_SKU } });
    expect(row).not.toBeNull();
    expect(row?.grantsModule).toBe('M18');
    expect(row?.monthlyCents).toBeNull();
    expect(row?.oneTimeCents).toBeNull();
    expect(row?.stripePriceId).toBeNull();
  });

  it('a tenant without the add-on: M18 is not entitled and is closed at ON, as before', async () => {
    const e = await entitlements(T.plain);
    expect(e.allowedModules).not.toContain('M18');
    expect(decideModuleAccess('M18', 'ON', e.allowedModules, owner)).toMatchObject({
      allowed: false,
      reason: 'MODULE_OFF',
    });
  });

  it('a live active add-on opens M18 at ON for that tenant', async () => {
    const e = await entitlements(T.granted);
    expect(e.allowedModules).toContain('M18');
    expect(decideModuleAccess('M18', 'ON', e.allowedModules, owner).allowed).toBe(true);
  });

  it('an ended add-on (a cancellation) closes it again, and the row is kept', async () => {
    const e = await entitlements(T.ended);
    expect(e.allowedModules).not.toContain('M18');
    expect(decideModuleAccess('M18', 'ON', e.allowedModules, owner).allowed).toBe(false);
    const rows = await admin!.addOn.findMany({ where: { tenantId: T.ended, sku: ADDON_SKU } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.endedAt).not.toBeNull();
  });

  it('DEV and PILOT are unchanged, with or without the grant', async () => {
    for (const tenant of [T.plain, T.granted]) {
      const e = await entitlements(tenant);
      expect(decideModuleAccess('M18', 'DEV', e.allowedModules, staff).allowed).toBe(true);
      expect(decideModuleAccess('M18', 'DEV', e.allowedModules, owner)).toMatchObject({
        allowed: false,
        reason: 'DEV_INTERNAL_ONLY',
      });
      expect(decideModuleAccess('M18', 'PILOT', e.allowedModules, owner).allowed).toBe(true);
      expect(decideModuleAccess('M18', 'PILOT', e.allowedModules, member)).toMatchObject({
        allowed: false,
        reason: 'PILOT_MANAGERS_ONLY',
      });
    }
  });

  it('the grant stays with its own tenant (tenant isolation)', async () => {
    const other = await entitlements(T.plain);
    expect(other.allowedModules).not.toContain('M18');
  });
});
