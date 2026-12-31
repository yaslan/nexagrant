import { describe, test, expect, vi, beforeEach } from 'vitest';

/**
 * NG-690 — checkout and a plan that is not for sale. A public, published plan at
 * $0 (TTO Edition) must be refused before any Stripe call, as an unknown plan
 * (400), not priced as a $0 line that trips the provider minimum (500 "Pricing
 * error"). A priced plan still reaches Stripe with its list amount.
 *
 * Stripe is a spy behind a key that looks live. The storefront is the real one:
 * only its repository (the `Plan` rows) is replaced, so the sellability rule in
 * `storefront.ts` is what decides.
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

const request = (sku: string) =>
  new Request('http://localhost:3234/api/billing/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: [{ sku, billingCycle: 'monthly' }] }),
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
  // No Stripe subscription on the tenant: checkout is open.
  m.withTenant.mockImplementation(async (_t: string, fn: (tx: unknown) => unknown) =>
    fn({ subscription: { findUnique: async () => null } })
  );
  m.tierForTenant.mockResolvedValue({
    shopfront: { code: 'NONE', percentOff: 0 },
    effective: { code: 'NONE', percentOff: 0 },
    locked: false,
  });
  m.taxLineForTenant.mockResolvedValue({ country: 'TR', ratePercent: 20, vatMinor: 1_740, resolved: true });
  m.checkoutCreate.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe.test/cs_test_1' });
  m.listPublicPlans.mockResolvedValue([row('tto-edition', 'TTO Edition', 0, 0), row('pro', 'Pro', 8_700, 74_700)]);
  m.plansVisibleToTenant.mockResolvedValue([
    row('tto-edition', 'TTO Edition', 0, 0),
    row('pro', 'Pro', 8_700, 74_700),
  ]);
});

describe('POST /api/billing/checkout and a plan not for sale (NG-690)', () => {
  test('a $0 public plan is refused as unknown before any Stripe call', async () => {
    const res = await checkout.POST(request('plan-tto-edition'));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: 'Unknown plan: plan-tto-edition' });
    expect(m.checkoutCreate).not.toHaveBeenCalled();
  });

  test('a priced plan still reaches Stripe, with its list amount as the unit amount', async () => {
    const res = await checkout.POST(request('plan-pro'));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ url: 'https://checkout.stripe.test/cs_test_1' });
    expect(m.checkoutCreate).toHaveBeenCalledTimes(1);
    // The provider call carries the server-priced 8,700 minor units, not anything the request sent.
    expect(JSON.stringify(m.checkoutCreate.mock.calls[0]?.[0])).toContain('"unit_amount":8700');
  });
});

/**
 * NG-702 (3) — a campaign that takes a paid plan to $0 is a legal, priced line,
 * but the provider cannot take it. The answer is a 4xx that names the reason,
 * and no provider session is opened. It used to be a 500 "Pricing error".
 */
describe('POST /api/billing/checkout when the amount is under the provider minimum (NG-702)', () => {
  const fullCampaign = {
    shopfront: { code: 'CAMP100', percentOff: 100 },
    effective: { code: 'CAMP100', percentOff: 100 },
    locked: false,
  };

  test('a 100% campaign is refused with 400 and a reason code, before any Stripe call', async () => {
    m.tierForTenant.mockResolvedValue(fullCampaign);
    const res = await checkout.POST(request('plan-pro'));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ code: 'AMOUNT_BELOW_MINIMUM' });
    expect(m.checkoutCreate).not.toHaveBeenCalled();
  });
});
