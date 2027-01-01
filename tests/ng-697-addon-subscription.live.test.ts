import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Role, type PrismaClient } from '@prisma/client';
import { createDbClient, type TenantTx } from '@/lib/db';
import type { AddonStatus } from '@/lib/billing/addon-status';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

/**
 * NG-697 — an add-on row grants only while its subscription is live, against the real database.
 *
 * Each of the five subscription states is written as a real `Subscription` row with an open
 * `AddOn` row (`endedAt` null) and an M18 `ModuleState`. Then three reads are checked:
 *  - `getEntitlements` (the plan side: M18 module, seats, workspaces, AI credits);
 *  - `readAddonStatus` (the settings card: active / suspended / not for sale);
 *  - `checkModuleAccessForTenant` (the door: subscription to `decideModuleAccess`).
 * Each read is compared with a twin tenant that has the same subscription and no add-on row, so
 * the add-on's contribution is measured, not assumed.
 *
 * The code under test runs over the RLS-subject role; fixtures and read-back use the owner.
 */

const SUITE = 'ng-697-addon-subscription.live';
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng697-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const SKU = 'addon_m18';
const MODULE = 'M18';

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
const { readAddonStatus } = await import('@/lib/billing/addon-status');
const { checkModuleAccessForTenant } = await import('@/lib/modules/tenant-access');

const rlsUrl = requireRlsTestUrl(envValue('DATABASE_URL_RLS_TEST'), SUITE);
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

type SubState = 'ACTIVE' | 'TRIALING' | 'CANCELED' | 'PAUSED' | 'PAST_DUE';
const STATES: readonly SubState[] = ['ACTIVE', 'TRIALING', 'CANCELED', 'PAUSED', 'PAST_DUE'];
/** The only states in which the add-on row grants anything (addon-live.ts). */
const LIVE: ReadonlySet<SubState> = new Set(['ACTIVE', 'TRIALING']);
/** What the settings card shows for an open row, with the sale closed (M18 addonPurchasable false). */
const CARD: Record<SubState, AddonStatus> = {
  ACTIVE: 'active',
  TRIALING: 'active',
  CANCELED: 'notForSale',
  PAUSED: 'suspended',
  PAST_DUE: 'suspended',
};

/** `pro` is a catalogue plan id: getEntitlements reads it without a `Plan` row. */
const PLAN_ID = 'pro';
const owner = { role: Role.TENANT_OWNER, isPlatformAdmin: false };

/** Tenant id for a state: `with` holds the open add-on row, `twin` has none. */
const tenantFor = (s: SubState, kind: 'with' | 'twin') => `${RUN}-${s.toLowerCase()}-${kind}`;
const ALL_TENANTS = STATES.flatMap((s) => [tenantFor(s, 'with'), tenantFor(s, 'twin')]);

let createdCatalog = false;

async function wipeRows(): Promise<void> {
  await admin!.addOn.deleteMany({ where: { tenantId: { in: presentIds(ALL_TENANTS) } } });
  await admin!.moduleState.deleteMany({ where: { tenantId: { in: presentIds(ALL_TENANTS) } } });
  await admin!.subscription.deleteMany({ where: { tenantId: { in: presentIds(ALL_TENANTS) } } });
}

/** A real subscription in `status`; the `with` tenant also gets an open M18 add-on row and ModuleState ON. */
async function arrange(s: SubState, kind: 'with' | 'twin'): Promise<string> {
  const tenantId = requireId(tenantFor(s, kind), 'tenantId');
  await admin!.subscription.create({
    data: { tenantId, planId: PLAN_ID, status: s, provider: 'stripe' },
  });
  if (kind === 'with') {
    await admin!.addOn.create({ data: { tenantId, sku: SKU, quantity: 1, endedAt: null, cancelAt: null } });
  }
  await admin!.moduleState.create({ data: { tenantId, moduleId: MODULE, status: 'ON' } });
  return tenantId;
}

async function entitlementsOf(tenantId: string) {
  return withTenant(tenantId, (tx: TenantTx) => getEntitlements(tenantId, tx));
}

async function cardOf(tenantId: string) {
  return withTenant(tenantId, (tx: TenantTx) => readAddonStatus(tx, tenantId, 'M18'));
}

describe.skipIf(!reachable)('add-on follows the live subscription (live DB, NG-697)', () => {
  let grants: { seats: number; workspaces: number; credits: number };

  beforeAll(async () => {
    // The M18 add-on SKU. Seeded in a normal database; created here only when it is missing.
    const existing = await admin!.addOnCatalog.findUnique({ where: { sku: SKU } });
    if (!existing) {
      await admin!.addOnCatalog.create({
        data: {
          sku: SKU,
          name: SKU,
          currency: 'EUR',
          grantsModule: MODULE,
          grantsSeats: 2,
          grantsWorkspaces: 1,
          grantsCredits: 250,
        },
      });
      createdCatalog = true;
    }
    const catalog = existing ?? (await admin!.addOnCatalog.findUnique({ where: { sku: SKU } }));
    if (catalog?.grantsModule !== MODULE) {
      throw new Error(`addon_m18 catalogue row does not grant M18 (grantsModule=${catalog?.grantsModule ?? 'null'})`);
    }
    grants = {
      seats: catalog.grantsSeats ?? 0,
      workspaces: catalog.grantsWorkspaces ?? 0,
      credits: catalog.grantsCredits ?? 0,
    };
    await admin!.tenant.createMany({
      data: ALL_TENANTS.map((id) => ({ id, name: id, slug: id, country: 'TR' })),
    });
  });

  beforeEach(wipeRows);

  afterAll(async () => {
    await wipeRows();
    await admin!.tenant.deleteMany({ where: { id: { in: presentIds(ALL_TENANTS) } } });
    if (createdCatalog) await admin!.addOnCatalog.deleteMany({ where: { sku: SKU } });
    await Promise.all([admin?.$disconnect(), rls?.$disconnect()]);
  });

  it.each(STATES)('%s: getEntitlements opens M18 and its grants only when the subscription is live', async (s) => {
    const withRow = await arrange(s, 'with');
    const twin = await arrange(s, 'twin');
    const open = await entitlementsOf(withRow);
    const base = await entitlementsOf(twin);
    const live = LIVE.has(s);

    expect(open.allowedModules.includes(MODULE)).toBe(live);
    expect(open.seats - base.seats).toBe(live ? grants.seats : 0);
    expect(open.workspaces - base.workspaces).toBe(live ? grants.workspaces : 0);
    expect(open.aiCreditsMonthly - base.aiCreditsMonthly).toBe(live ? grants.credits : 0);
  });

  it.each(STATES)('%s: readAddonStatus shows active, suspended or not for sale, never purchasable', async (s) => {
    const withRow = await arrange(s, 'with');
    const card = await cardOf(withRow);

    expect(card.status).toBe(CARD[s]);
    expect(card.status).not.toBe('purchasable');
    if (s === 'CANCELED') expect(card.endsAt).toBeNull();
  });

  it.each(STATES)('%s: subscription to decideModuleAccess keeps the door closed unless live', async (s) => {
    const withRow = await arrange(s, 'with');
    const result = await checkModuleAccessForTenant(withRow, MODULE, owner);

    expect(result.allowed).toBe(LIVE.has(s));
    if (!LIVE.has(s)) expect(result.reason).toBe('MODULE_OFF');
  });
});
