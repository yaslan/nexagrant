/**
 * NG-639 — every platform plan against every feature behind the NexaGrant plan gate, through the
 * real gate and the real `getEntitlements`, for a tenant whose registration trial has run out.
 *
 * EXPECTED is typed by hand from the pricing page, not derived from the catalogue: a plan or a
 * gated feature added without a line here fails the completeness tests.
 */
import { describe, expect, it, vi } from 'vitest';
import type { TenantTx } from '@/lib/db';
import type { Action } from '@/lib/rbac';
import { PLAN_GRANTS } from '@/lib/billing/catalog';
import { INTERNAL_PLAN_CHOICES } from '@/lib/billing/internal-plan';
import { NG_KEY_ROUTES, NG_ROUTE_BINDINGS } from './bindings';
import type { NgFeatureKey } from './features';
import { NG_GATE_CODES, ngFeatureGate } from './gate';
import { PLATFORM_PLAN_FEATURES } from './platform-features';

// This table is about plans. M0 (behind eligibility_check) is "Yakında" in the product, which refuses
// every plan alike as NG_MODULE_CLOSED (NG-629), so it is read here as an open module.
vi.mock('@/modules/m0/manifest', async (importOriginal) => {
  const { m0Manifest } = await importOriginal<typeof import('@/modules/m0/manifest')>();
  return { m0Manifest: { ...m0Manifest, statusBadge: 'beta', planTiers: ['free', 'basic', 'pro', 'ultra'] } };
});

const ACTIONS: Record<(typeof PLATFORM_PLAN_FEATURES)[number], Action> = {
  call_search: 'search_calls',
  call_api: 'search_calls',
  partner_search: 'view_partner_search',
  similar_projects: 'view_partner_search',
  eligibility_check: 'search_calls',
};
const FEATURES = Object.keys(ACTIONS) as (keyof typeof ACTIONS)[];

const NOTHING: readonly NgFeatureKey[] = [];
const CALLS: readonly NgFeatureKey[] = ['call_search', 'call_api', 'eligibility_check'];
const ALL: readonly NgFeatureKey[] = [
  'call_search',
  'call_api',
  'partner_search',
  'similar_projects',
  'eligibility_check',
];
const EXPECTED: Record<string, readonly NgFeatureKey[]> = {
  free: NOTHING,
  basic: CALLS,
  pro: ALL,
  ultra: ALL,
  'tto-edition': CALLS, // M1 in its limited form only (FO-41)
  'public-starter': CALLS,
  'public-team': ALL,
  'public-institution': ALL,
};

const NOW = new Date('2026-12-28T09:00:00Z');
const ENDED_TRIAL = {
  tenantId: 't1',
  planId: 'ng-pro',
  status: 'TRIALING',
  provider: 'ng-trial',
  trialSegment: 'default',
  trialStartedAt: new Date('2026-12-01T09:00:00Z'),
  trialEndsAt: new Date('2026-12-15T21:00:00Z'),
  trialEndPlanId: 'ng-free',
  trialEndedAt: null,
};

interface PlatformRow {
  planId: string;
  status: string;
  provider: string;
  addOns?: { sku: string; quantity: number; endedAt: Date | null }[];
}

function fakeTx(subscription: PlatformRow | null): TenantTx {
  const free = { id: 'ng-free', tier: 'free', sortOrder: 1, sellable: false, isFallback: true };
  return {
    ngSubscription: { findUnique: async () => ENDED_TRIAL },
    ngPlan: { findUnique: async () => free, findFirst: async () => free },
    ngPlanFeature: {
      findMany: async () => [{ planId: 'ng-free', featureKey: 'org_profile', limitValue: null }],
    },
    moduleState: { findUnique: async () => ({ status: 'ON' }) },
    tenant: {
      findUnique: async () => ({
        id: 't1',
        subscription: subscription ? { addOns: [], planVersion: null, ...subscription } : null,
        moduleStates: [],
      }),
    },
    addOnCatalog: {
      findMany: async () => [
        { sku: 'addon_m1', grantsModule: 'M1', grantsSeats: null, grantsCredits: null, grantsWorkspaces: null },
      ],
    },
  } as unknown as TenantTx;
}

async function openFeatures(subscription: PlatformRow | null): Promise<NgFeatureKey[]> {
  const open: NgFeatureKey[] = [];
  for (const feature of FEATURES) {
    const d = await ngFeatureGate(
      fakeTx(subscription),
      { tenantId: 't1', role: 'TENANT_OWNER' },
      ACTIONS[feature],
      feature,
      NOW
    );
    if (d.allowed) open.push(feature);
    else expect(d.code).toBe(NG_GATE_CODES.notInPlan);
  }
  return open;
}

describe('platform plan × gated feature, registration trial over (NG-639)', () => {
  it('the table names every platform plan', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual(PLAN_GRANTS.map((g) => g.planId).sort());
  });

  it('the table covers every feature a route or page is gated by', () => {
    // Session routes and API key doors both gate a feature (NG-657: `call_api` is a key door only).
    const bound = [
      ...new Set([...NG_ROUTE_BINDINGS.map((b) => b.feature), ...NG_KEY_ROUTES.flatMap((k) => (k.feature ? [k.feature] : []))]),
    ].sort();
    expect([...FEATURES].sort()).toEqual(bound);
    expect([...PLATFORM_PLAN_FEATURES].sort()).toEqual(bound);
  });

  it.each(PLAN_GRANTS.map((g) => g.planId))('%s, paid through Stripe', async (planId) => {
    expect(await openFeatures({ planId, status: 'ACTIVE', provider: 'stripe' })).toEqual(EXPECTED[planId]);
  });

  it.each(INTERNAL_PLAN_CHOICES.filter((id) => id !== 'free'))('%s, assigned internally by an admin', async (planId) => {
    expect(await openFeatures({ planId, status: 'ACTIVE', provider: 'internal' })).toEqual(EXPECTED[planId]);
  });

  it('no platform subscription: nothing opens', async () => {
    expect(await openFeatures(null)).toEqual([]);
  });

  it.each(['CANCELED', 'PAST_DUE', 'PAUSED'])('an ultra row that is %s opens nothing', async (status) => {
    expect(await openFeatures({ planId: 'ultra', status, provider: 'internal' })).toEqual([]);
  });

  it('Basic with the M1 add-on opens partner search too', async () => {
    const addOns = [{ sku: 'addon_m1', quantity: 1, endedAt: null }];
    expect(await openFeatures({ planId: 'basic', status: 'ACTIVE', provider: 'stripe', addOns })).toEqual(ALL);
  });
});
