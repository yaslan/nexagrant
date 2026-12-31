import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NO_DISCOUNT_TIER, type DiscountTier } from './catalog';

/**
 * NG-690: a plan is for sale only when its list price is above zero in both
 * cycles it is sold in. A `Plan` row that is public and published with a $0
 * version (TTO Edition) used to pass `purchasable()` and was quoted at 0.00 and
 * accepted by the cart and checkout. Tested here at the storefront seam, with the
 * repository mocked, so the rule itself is what is under test.
 *
 * The campaign case stays legal: a coupon that takes a *paid* list price to 0 is
 * still priced (the list price decides sellability, not the charged amount).
 */

const listPublicPlans = vi.fn();
const plansVisibleToTenant = vi.fn();

vi.mock('./plan-repository', () => ({
  listPublicPlans: () => listPublicPlans(),
  plansVisibleToTenant: (tenantId: string) => plansVisibleToTenant(tenantId),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

const { storefrontPlans, priceLineForTenant, priceStorefront, priceTierSchedule, PlanNotAvailableError } =
  await import('./storefront');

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
      modules: ['M1', 'M4', 'M7'],
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      plan: { name: planId.toUpperCase(), visibility },
    },
  };
}

/** A tier that takes every price to zero, as a 100% campaign coupon would. */
const FULL_CAMPAIGN: DiscountTier = { code: 'FULL100', percentOff: 100, rank: 1, cumulativeSubscribers: 0 };

beforeEach(() => {
  listPublicPlans.mockReset();
  plansVisibleToTenant.mockReset();
});

describe('a plan with no list price is not for sale (NG-690)', () => {
  it('is left out of the public list when both cycles are $0 (TTO Edition shape)', async () => {
    listPublicPlans.mockResolvedValue([row('tto-edition', 0, 0), row('pro', 8_700, 74_700)]);
    const plans = await storefrontPlans(null);
    expect(plans.map((plan) => plan.planId)).toEqual(['pro']);
  });

  it('is left out of a tenant list too when it is $0', async () => {
    plansVisibleToTenant.mockResolvedValue([row('tto-edition', 0, 0, 'private'), row('pro', 8_700, 74_700)]);
    const plans = await storefrontPlans('tenant-1');
    expect(plans.map((plan) => plan.planId)).toEqual(['pro']);
  });

  it('stays listed when only one cycle is priced: each cycle is sold on its own', async () => {
    listPublicPlans.mockResolvedValue([
      row('monthly-only', 8_700, 0),
      row('yearly-only', 0, 74_700),
      row('pro', 8_700, 74_700),
    ]);
    const plans = await storefrontPlans(null);
    expect(plans.map((plan) => plan.planId)).toEqual(['monthly-only', 'yearly-only', 'pro']);
  });

  it('a monthly-only plan is refused yearly at checkout, and sold monthly', async () => {
    plansVisibleToTenant.mockResolvedValue([row('monthly-only', 8_700, 0, 'public')]);
    await expect(
      priceLineForTenant({ sku: 'plan-monthly-only', billingCycle: 'yearly' }, NO_DISCOUNT_TIER, 'tenant-1')
    ).rejects.toBeInstanceOf(PlanNotAvailableError);
    const line = await priceLineForTenant(
      { sku: 'plan-monthly-only', billingCycle: 'monthly' },
      NO_DISCOUNT_TIER,
      'tenant-1'
    );
    expect(line.amountMinor).toBe(8_700);
  });

  it('a yearly-only plan is refused monthly at checkout, and sold yearly', async () => {
    plansVisibleToTenant.mockResolvedValue([row('yearly-only', 0, 74_700, 'public')]);
    await expect(
      priceLineForTenant({ sku: 'plan-yearly-only', billingCycle: 'monthly' }, NO_DISCOUNT_TIER, 'tenant-1')
    ).rejects.toBeInstanceOf(PlanNotAvailableError);
    const line = await priceLineForTenant(
      { sku: 'plan-yearly-only', billingCycle: 'yearly' },
      NO_DISCOUNT_TIER,
      'tenant-1'
    );
    expect(line.amountMinor).toBe(74_700);
  });

  it('a card marks the unpriced cycle as not sold, so the page never offers it at $0', async () => {
    listPublicPlans.mockResolvedValue([row('monthly-only', 8_700, 0)]);
    const [card] = priceStorefront(await storefrontPlans(null), NO_DISCOUNT_TIER, NO_DISCOUNT_TIER);
    expect(card?.monthly.sellable).toBe(true);
    expect(card?.yearly.sellable).toBe(false);
  });

  it('is refused at checkout: a $0 sku is an unavailable plan, not a 0.00 line', async () => {
    plansVisibleToTenant.mockResolvedValue([row('tto-edition', 0, 0, 'public')]);
    await expect(
      priceLineForTenant({ sku: 'plan-tto-edition', billingCycle: 'monthly' }, NO_DISCOUNT_TIER, 'tenant-1')
    ).rejects.toBeInstanceOf(PlanNotAvailableError);
  });
});

describe('what stays legal (NG-690 must not change these)', () => {
  it('a paid plan keeps being sold at its list price', async () => {
    plansVisibleToTenant.mockResolvedValue([row('pro', 8_700, 74_700)]);
    const line = await priceLineForTenant({ sku: 'plan-pro', billingCycle: 'monthly' }, NO_DISCOUNT_TIER, 'tenant-1');
    expect(line.amountMinor).toBe(8_700);
  });

  it('a paid plan that a campaign coupon takes to zero is still priced, not refused', async () => {
    plansVisibleToTenant.mockResolvedValue([row('pro', 8_700, 74_700)]);
    const line = await priceLineForTenant({ sku: 'plan-pro', billingCycle: 'monthly' }, FULL_CAMPAIGN, 'tenant-1');
    expect(line.amountMinor).toBe(0);
  });

  it('the free fallback is still not for sale, whatever its figures', async () => {
    listPublicPlans.mockResolvedValue([row('free', 8_700, 74_700), row('pro', 8_700, 74_700)]);
    const plans = await storefrontPlans(null);
    expect(plans.map((plan) => plan.planId)).toEqual(['pro']);
  });
});

describe('the tier schedule shows no $0 for a cycle with no price (NG-690)', () => {
  it('a yearly-only plan has no monthly figure in any tier row: the cell carries no amount', async () => {
    listPublicPlans.mockResolvedValue([row('yearly-only', 0, 74_700), row('pro', 8_700, 74_700)]);
    const plans = await storefrontPlans(null);
    const schedule = priceTierSchedule(plans, [NO_DISCOUNT_TIER, FULL_CAMPAIGN]);
    expect(schedule).toHaveLength(2);
    for (const tierRow of schedule) {
      const yearlyOnly = tierRow.cells.find((cell) => cell.planId === 'yearly-only');
      expect(yearlyOnly?.amountMinor).toBeNull();
    }
  });

  it('a priced monthly figure is still drawn for the plan that has one', async () => {
    listPublicPlans.mockResolvedValue([row('yearly-only', 0, 74_700), row('pro', 8_700, 74_700)]);
    const plans = await storefrontPlans(null);
    const [noCampaign] = priceTierSchedule(plans, [NO_DISCOUNT_TIER]);
    expect(noCampaign?.cells.find((cell) => cell.planId === 'pro')?.amountMinor).toBe(8_700);
  });
});
