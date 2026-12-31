import { describe, test, expect, vi, beforeEach } from 'vitest';

/**
 * NG-662 (B1) — the live Stripe checkout line must not name a campaign that is not running.
 *
 * With no campaign the server prices at the "NONE" tier (0%). The Stripe line description used to be
 * `PLAN · NONE (-0%)`, which the customer sees on Stripe's page. The description is now written only
 * when `hasCampaign` holds. Amounts and `metadata` are unchanged in both cases.
 */

const { sessionCreateMock, authMock, tierForTenantMock, priceLineForTenantMock, taxLineForTenantMock } = vi.hoisted(() => {
  // Must be set before the route module is evaluated: the route builds its Stripe client at import time.
  process.env.STRIPE_SECRET_KEY = 'sk_test_unit_campaign_line';
  return {
    sessionCreateMock: vi.fn(),
    authMock: vi.fn(),
    tierForTenantMock: vi.fn(),
    priceLineForTenantMock: vi.fn(),
    taxLineForTenantMock: vi.fn(),
  };
});

vi.mock('stripe', () => {
  class StripeStub {
    checkout = { sessions: { create: sessionCreateMock } };
    constructor(_key: string, _options: unknown) {}
  }
  return { default: StripeStub };
});

vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('@/lib/billing/tenant-tier', () => ({ tierForTenant: tierForTenantMock }));
vi.mock('@/lib/billing/checkout-tax', () => ({ taxLineForTenant: taxLineForTenantMock }));
vi.mock('@/lib/billing/subscription-owner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/subscription-owner')>()),
  checkoutBlocker: () => null,
}));
vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  withTenant: vi.fn(async () => null),
}));
vi.mock('@/lib/app-url', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app-url')>()),
  appUrl: () => 'https://app.example.test',
}));
vi.mock('@/lib/billing/storefront', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/storefront')>()),
  priceLineForTenant: priceLineForTenantMock,
}));

const { POST } = await import('@/app/api/billing/checkout/route');

const TENANT_SESSION = {
  user: { id: 'user-1', email: 'owner@example.com' },
  tenantId: 'demo-tenant',
  role: 'TENANT_OWNER',
  workspaceIds: [],
  isPlatformAdmin: false,
};

const NO_CAMPAIGN = { code: 'NONE', percentOff: 0 };

function checkoutRequest(): Request {
  return new Request('http://localhost:3000/api/billing/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: [{ sku: 'plan-pro', billingCycle: 'monthly' }] }),
  });
}

type SessionParams = {
  line_items: Array<{ price_data: { currency: string; unit_amount: number; product_data: Record<string, unknown> } }>;
  metadata: Record<string, string>;
};

function sentParams(): SessionParams {
  const call = sessionCreateMock.mock.calls[0];
  if (!call) throw new Error('Stripe checkout session was not created');
  return call[0] as SessionParams;
}

beforeEach(() => {
  authMock.mockReset().mockResolvedValue(TENANT_SESSION);
  sessionCreateMock.mockReset().mockResolvedValue({ url: 'https://checkout.example.test/session' });
  taxLineForTenantMock.mockReset().mockResolvedValue({ country: 'TR', ratePercent: 20, vatMinor: 1_740, resolved: true });
});

describe('POST /api/billing/checkout — Stripe line description (NG-662 B1)', () => {
  test('without a campaign the line names no campaign code and no percentage', async () => {
    tierForTenantMock.mockResolvedValue({ shopfront: NO_CAMPAIGN, effective: NO_CAMPAIGN, locked: false });
    priceLineForTenantMock.mockResolvedValue({
      sku: 'plan-pro',
      name: 'Pro',
      kind: 'plan',
      billingCycle: 'monthly',
      quantity: 1,
      currency: 'USD',
      amountMinor: 8_700,
      listAmountMinor: 8_700,
      totalMinor: 8_700,
      percentOff: 0,
      campaignCode: 'NONE',
      monthlyEquivalentMinor: 8_700,
      recurringInterval: 'month',
    });

    const res = await POST(checkoutRequest());

    expect(res.status).toBe(200);
    const params = sentParams();
    const line = params.line_items[0]!;
    expect(line.price_data.product_data).not.toHaveProperty('description');
    expect(line.price_data.product_data).toEqual({ name: 'Pro' });
    expect(JSON.stringify(params.line_items)).not.toContain('NONE');
    expect(JSON.stringify(params.line_items)).not.toContain('-0%');
    // The charge itself is the catalogue price, unchanged.
    expect(line.price_data.unit_amount).toBe(8_700);
  });

  test('with a running campaign the line names the code and the percentage; amounts and metadata are unchanged', async () => {
    const ILK5 = { code: 'ILK5', percentOff: 70 };
    tierForTenantMock.mockResolvedValue({ shopfront: ILK5, effective: ILK5, locked: false });
    priceLineForTenantMock.mockResolvedValue({
      sku: 'plan-pro',
      name: 'Pro',
      kind: 'plan',
      billingCycle: 'monthly',
      quantity: 1,
      currency: 'USD',
      amountMinor: 2_610,
      listAmountMinor: 8_700,
      totalMinor: 2_610,
      percentOff: 70,
      campaignCode: 'ILK5',
      monthlyEquivalentMinor: 2_610,
      recurringInterval: 'month',
    });

    const res = await POST(checkoutRequest());

    expect(res.status).toBe(200);
    const params = sentParams();
    expect(params.line_items[0]).toMatchObject({
      price_data: {
        currency: 'usd',
        unit_amount: 2_610,
        product_data: { name: 'Pro', description: 'PLAN · ILK5 (-70%)' },
        recurring: { interval: 'month' },
      },
      quantity: 1,
    });
    expect(params.metadata).toMatchObject({
      activeTier: 'ILK5',
      discountPercent: '70',
      totalMinor: '2610',
      couponCode: 'NONE',
    });
  });

  test('a lifetime licence under its fixed campaign keeps its campaign line', async () => {
    tierForTenantMock.mockResolvedValue({ shopfront: NO_CAMPAIGN, effective: NO_CAMPAIGN, locked: false });
    priceLineForTenantMock.mockResolvedValue({
      sku: 'lifetime-ultra',
      name: 'Ultra Lifetime',
      kind: 'lifetime',
      billingCycle: 'one-time',
      quantity: 1,
      currency: 'USD',
      amountMinor: 64_400,
      listAmountMinor: 128_800,
      totalMinor: 64_400,
      percentOff: 50,
      campaignCode: 'OMURBOYU20',
      monthlyEquivalentMinor: 64_400,
      recurringInterval: null,
    });

    const res = await POST(checkoutRequest());

    expect(res.status).toBe(200);
    const params = sentParams();
    expect(params.line_items[0]).toMatchObject({
      price_data: {
        unit_amount: 64_400,
        product_data: { name: 'Ultra Lifetime', description: 'LIFETIME · OMURBOYU20 (-50%)' },
      },
    });
    expect(params.line_items[0]!.price_data).not.toHaveProperty('recurring');
  });
});
