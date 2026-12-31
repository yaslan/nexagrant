import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NO_DISCOUNT_TIER } from '@/lib/billing/catalog';

/**
 * NG-690 (N-1): the quote answer says WHY a line was left out. A yearly-only
 * plan asked for monthly is refused because of its cycle, not because the
 * organisation may not buy the plan, and the drawer must be able to say so.
 *
 * The route is exercised with the real storefront seam and a mocked plan
 * repository, so the reason reaches the response through the same path a
 * browser's cart takes.
 */

const plansVisibleToTenant = vi.fn();
const listPublicPlans = vi.fn();

vi.mock('@/lib/billing/plan-repository', () => ({
  plansVisibleToTenant: (tenantId: string) => plansVisibleToTenant(tenantId),
  listPublicPlans: () => listPublicPlans(),
}));

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => ({ tenantId: 'tenant-1' })),
}));

vi.mock('@/lib/billing/active-tier', () => ({
  getActiveTier: () => NO_DISCOUNT_TIER,
}));

vi.mock('@/lib/billing/tenant-tier', () => ({
  tierForTenant: vi.fn(async () => null),
}));

vi.mock('@/lib/request-origin', () => ({
  refuseForeignOrigin: () => null,
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

const { POST } = await import('./route');

function row(planId: string, monthly: number, yearly: number, visibility = 'public') {
  return {
    plan: { id: planId, name: planId.toUpperCase(), visibility },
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
      modules: ['M1'],
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      plan: { name: planId.toUpperCase(), visibility },
    },
  };
}

function quoteRequest(items: unknown[]): Request {
  return new Request('http://localhost/api/billing/quote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  });
}

beforeEach(() => {
  plansVisibleToTenant.mockReset();
  listPublicPlans.mockReset();
});

describe('quote answer names the reason a line was left out (NG-690, N-1)', () => {
  it('a cycle with no price is reported as cycle-unpriced, and the old unavailable field is kept', async () => {
    plansVisibleToTenant.mockResolvedValue([row('yearly-only', 0, 74_700), row('pro', 8_700, 74_700)]);
    const res = await POST(quoteRequest([{ sku: 'plan-yearly-only', billingCycle: 'monthly', quantity: 1 }]));
    const body = await res.json();

    expect(body.unavailable).toEqual(['plan-yearly-only']);
    expect(body.unavailableReasons).toEqual([{ sku: 'plan-yearly-only', reason: 'cycle-unpriced' }]);
    expect(body.lines).toEqual([]);
    expect(body).toHaveProperty('totalMinor', 0);
  });

  it('a plan the viewer may not buy at all keeps its own reason, not cycle-unpriced', async () => {
    plansVisibleToTenant.mockResolvedValue([row('tto-edition', 0, 0, 'public'), row('pro', 8_700, 74_700)]);
    const res = await POST(quoteRequest([{ sku: 'plan-tto-edition', billingCycle: 'monthly' }]));
    const body = await res.json();

    expect(body.unavailable).toEqual(['plan-tto-edition']);
    expect(body.unavailableReasons).toEqual([{ sku: 'plan-tto-edition', reason: 'not-visible' }]);
  });

  it('a sellable cycle is still priced, and no reason is reported for it', async () => {
    plansVisibleToTenant.mockResolvedValue([row('yearly-only', 0, 74_700)]);
    const res = await POST(quoteRequest([{ sku: 'plan-yearly-only', billingCycle: 'yearly' }]));
    const body = await res.json();

    expect(body.unavailable).toEqual([]);
    expect(body.unavailableReasons).toEqual([]);
    expect(body.lines).toHaveLength(1);
    expect(body.lines[0].amountMinor).toBe(74_700);
  });
});
