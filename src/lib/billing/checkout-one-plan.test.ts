import { describe, test, expect, vi, beforeEach } from 'vitest';

/**
 * NG-696, NG-699 — a plan is bought on its own and once. One subscription gives one plan, so a
 * second line or a second unit would be charged and never delivered. Refused before Stripe is
 * called. Same set-up as `checkout-sellable.test.ts`; no database.
 *
 * NG-699 (review B-1) — nor is a plan sold next to a subscription that has not ended.
 */

const m = vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_unit_only_not_a_real_key';
  return {
    auth: vi.fn(),
    checkoutCreate: vi.fn(),
    tierForTenant: vi.fn(),
    taxLineForTenant: vi.fn(),
    withTenant: vi.fn(),
    listPublicPlans: vi.fn(),
    plansVisibleToTenant: vi.fn(),
    subscription: null as Record<string, unknown> | null,
  };
});

vi.mock('stripe', () => ({
  default: class StripeDouble {
    checkout = { sessions: { create: m.checkoutCreate } };
  },
}));
vi.mock('@/lib/auth', () => ({ auth: m.auth }));
vi.mock('@/lib/billing/tenant-tier', () => ({ tierForTenant: m.tierForTenant }));
vi.mock('@/lib/billing/checkout-tax', () => ({ taxLineForTenant: m.taxLineForTenant }));
vi.mock('@/lib/billing/plan-repository', () => ({
  listPublicPlans: () => m.listPublicPlans(),
  plansVisibleToTenant: (tenantId: string) => m.plansVisibleToTenant(tenantId),
}));
vi.mock('@/lib/db', () => ({
  withTenant: m.withTenant,
  prisma: {},
}));
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

const checkout = await import('@/app/api/billing/checkout/route');

/** A published version row, shaped as the repository returns it. */
function row(planId: string, name: string, monthly: number, yearly: number, visibility = 'public') {
  return {
    plan: { id: planId, name, visibility },
    version: {
      id: `pv_${planId}_1`,
      planId,
      version: 1,
      status: 'published',
      monthlyCents: monthly,
      yearlyCents: yearly,
      currency: 'USD',
      seats: 2,
      workspaces: 1,
      aiCreditsMonthly: 100,
      modules: ['M1', 'M4', 'M7'],
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      plan: { name, visibility },
    },
  };
}

type Item = { sku: string; quantity?: number; billingCycle?: string };
const request = (items: Item[]) =>
  new Request('http://localhost:3234/api/billing/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: items.map((item) => ({ billingCycle: 'monthly', ...item })) }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  m.auth.mockResolvedValue({
    user: { id: 'user-1', email: 'u@example.test' },
    tenantId: 'tenant-A',
    role: 'TENANT_OWNER',
    workspaceIds: [],
    isPlatformAdmin: false,
  });
  // No subscription on the tenant: checkout is open.
  m.subscription = null;
  m.withTenant.mockImplementation(async (_t: string, fn: (tx: unknown) => unknown) =>
    fn({ subscription: { findUnique: async () => m.subscription } })
  );
  m.tierForTenant.mockResolvedValue({
    shopfront: { code: 'NONE', percentOff: 0 },
    effective: { code: 'NONE', percentOff: 0 },
    locked: false,
  });
  m.taxLineForTenant.mockResolvedValue({ country: 'TR', ratePercent: 20, vatMinor: 1_740, resolved: true });
  m.checkoutCreate.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe.test/cs_test_1' });
  m.listPublicPlans.mockResolvedValue([row('basic', 'Basic', 2_900, 24_900), row('pro', 'Pro', 8_700, 74_700)]);
  m.plansVisibleToTenant.mockResolvedValue([
    row('basic', 'Basic', 2_900, 24_900),
    row('pro', 'Pro', 8_700, 74_700),
  ]);
});

describe('POST /api/billing/checkout sells one plan at a time', () => {
  test.each<[string, Item[], string]>([
    ['two plans', [{ sku: 'plan-basic' }, { sku: 'plan-pro' }], 'A plan is bought on its own'],
    ['a plan and a lifetime licence', [{ sku: 'plan-pro' }, { sku: 'lifetime-ultra', billingCycle: 'one-time' }], 'A plan is bought on its own'],
    ['the same plan on two lines', [{ sku: 'plan-pro' }, { sku: 'plan-pro' }], 'A plan is bought on its own'],
    ['two of one plan', [{ sku: 'plan-pro', quantity: 2 }], 'A plan is bought once'],
  ])('refuses %s', async (_name, items, error) => {
    const res = await checkout.POST(request(items));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error });
    expect(m.checkoutCreate).not.toHaveBeenCalled();
  });

  test('one plan goes to Stripe', async () => {
    const res = await checkout.POST(request([{ sku: 'plan-pro', quantity: 1 }]));
    expect(res.status).toBe(200);
    expect(m.checkoutCreate).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/billing/checkout and the subscription the tenant already has', () => {
  const sub = (provider: string, status: string, providerSubId: string | null = 'sub_1') => ({
    provider,
    status,
    providerSubId,
    trialEndsAt: null,
  });
  const LIFETIME: Item = { sku: 'lifetime-ultra', billingCycle: 'one-time' };

  test.each(
    ['stripe', 'iyzico'].flatMap((provider) =>
      ['ACTIVE', 'TRIALING', 'PAST_DUE', 'PAUSED'].map((status) => [provider, status] as const)
    )
  )('%s %s: 403 SUBSCRIPTION_RUNNING, no Stripe session', async (provider, status) => {
    m.subscription = sub(provider, status);
    const res = await checkout.POST(request([{ sku: 'plan-pro' }]));
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ code: 'SUBSCRIPTION_RUNNING' });
    expect(m.checkoutCreate).not.toHaveBeenCalled();
  });

  test.each([
    ['an ended Stripe subscription', sub('stripe', 'CANCELED')],
    ['an ended iyzico subscription', sub('iyzico', 'CANCELED')],
    ['the free plan', sub('stripe', 'ACTIVE', null)],
    ['a trial with no subscription behind it', sub('stripe', 'TRIALING', null)],
  ])('%s: the plan is sold', async (_name, row) => {
    m.subscription = row;
    const res = await checkout.POST(request([{ sku: 'plan-pro' }]));
    expect(res.status).toBe(200);
    expect(m.checkoutCreate).toHaveBeenCalledTimes(1);
  });

  test('the one-time licence is sold next to a running subscription, as before', async () => {
    m.subscription = sub('stripe', 'ACTIVE');
    const res = await checkout.POST(request([LIFETIME]));
    expect(res.status).toBe(200);
    expect(m.checkoutCreate).toHaveBeenCalledWith(expect.objectContaining({ mode: 'payment' }));
  });

  test.each([
    ['pilot', { ...sub('pilot', 'TRIALING', null), trialEndsAt: new Date('2099-01-01') }, 'PILOT_CHECKOUT_CLOSED'],
    ['internal plan', sub('internal', 'ACTIVE', null), 'INTERNAL_PLAN_CHECKOUT_CLOSED'],
  ])('%s: its own refusal stays, for the licence too', async (_name, row, code) => {
    m.subscription = row;
    for (const item of [{ sku: 'plan-pro' }, LIFETIME]) {
      const res = await checkout.POST(request([item]));
      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({ code });
    }
    expect(m.checkoutCreate).not.toHaveBeenCalled();
  });
});

/**
 * NG-702 (review order) — a tenant with a running subscription that asks for a plan a 100% campaign
 * takes to $0 is told about the running subscription, not the amount. The running check comes first,
 * so the amount refusal never speaks to a tenant who could not buy the plan anyway.
 */
describe('POST /api/billing/checkout: a running subscription wins over the provider minimum (NG-702)', () => {
  test('a 100% campaign on a plan, with a running subscription: 403 SUBSCRIPTION_RUNNING, no provider session', async () => {
    m.subscription = { provider: 'stripe', status: 'ACTIVE', providerSubId: 'sub_1', trialEndsAt: null };
    m.tierForTenant.mockResolvedValue({
      shopfront: { code: 'CAMP100', percentOff: 100 },
      effective: { code: 'CAMP100', percentOff: 100 },
      locked: false,
    });
    const res = await checkout.POST(request([{ sku: 'plan-pro' }]));
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ code: 'SUBSCRIPTION_RUNNING' });
    expect(m.checkoutCreate).not.toHaveBeenCalled();
  });
});
