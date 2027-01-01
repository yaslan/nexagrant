import { describe, it, expect } from 'vitest';
import { NO_DISCOUNT_TIER } from '@/lib/billing/catalog';
import { priceStorefrontPlan, type StorefrontPlan } from '@/lib/billing/storefront';

/**
 * NG-702 (2) — "about N% cheaper than monthly" is a claim about two prices. When
 * the monthly cycle has no list price there is nothing to compare with, so the
 * card must carry no percentage at all (not "0%").
 */
function plan(monthlyListMinor: number, yearlyListMinor: number): StorefrontPlan {
  return {
    planId: 'pro',
    sku: 'plan-pro',
    name: 'Pro',
    visibility: 'public',
    versionId: 'pv_pro_1',
    version: 1,
    currency: 'USD',
    monthlyListMinor,
    yearlyListMinor,
    seats: 2,
    workspaces: 1,
    aiCreditsMonthly: 100,
    modules: ['M1'],
    features: [],
  };
}

describe('yearlySavingPercent (NG-702)', () => {
  it('is null for a yearly-only plan: no monthly price, so no comparison', () => {
    const card = priceStorefrontPlan(plan(0, 74_700), NO_DISCOUNT_TIER, NO_DISCOUNT_TIER);
    expect(card.yearlySavingPercent).toBeNull();
    expect(card.monthly.sellable).toBe(false);
    expect(card.yearly.sellable).toBe(true);
  });

  it('is null when the yearly price saves nothing against twelve months', () => {
    const card = priceStorefrontPlan(plan(8_700, 104_400), NO_DISCOUNT_TIER, NO_DISCOUNT_TIER);
    expect(card.yearlySavingPercent).toBeNull();
  });

  it('is the whole-percent saving for a plan sold on both cycles', () => {
    // 87.00 × 12 = 1,044.00 against a 747.00 year → 28% cheaper (storefront.test.ts).
    const card = priceStorefrontPlan(plan(8_700, 74_700), NO_DISCOUNT_TIER, NO_DISCOUNT_TIER);
    expect(card.yearlySavingPercent).toBe(28);
  });
});
