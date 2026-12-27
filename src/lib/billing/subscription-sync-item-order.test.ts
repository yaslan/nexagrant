import type Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';

/**
 * NG-623. The plan and the add-ons of a Stripe subscription are recognised by their
 * price ids, never by their position in `items.data`. Stripe does not promise that the
 * plan item comes first, and the old `slice(1)` read silently dropped the first item.
 * Both orders must give the same plan and the same add-ons.
 */

const state = vi.hoisted(() => ({
  plans: [] as Array<{ id: string; stripePriceMonthly: string | null; stripePriceYearly: string | null }>,
  addOnCatalog: [] as Array<{ sku: string; stripePriceId: string | null }>,
}));

vi.mock('@/lib/db', () => ({
  prisma: {
    plan: {
      findFirst: vi.fn(async (args: { where: { OR: Array<Record<string, { in: string[] }>> } }) => {
        const wanted = new Set(args.where.OR.flatMap((clause) => Object.values(clause)[0]!.in));
        return (
          state.plans.find(
            (p) =>
              (p.stripePriceMonthly && wanted.has(p.stripePriceMonthly)) ||
              (p.stripePriceYearly && wanted.has(p.stripePriceYearly))
          ) ?? null
        );
      }),
    },
    addOnCatalog: {
      findMany: vi.fn(async (args: { where: { stripePriceId: { in: string[] } } }) => {
        const wanted = new Set(args.where.stripePriceId.in);
        return state.addOnCatalog.filter((c) => c.stripePriceId && wanted.has(c.stripePriceId));
      }),
    },
  },
  withTenant: vi.fn(),
}));

import { extractAddOnsFromSubscription, extractPlanIdFromSubscription } from './subscription-sync';

const PLAN_PRICE = 'price_pro_monthly';
const ADDON_PRICE = 'price_addon_m6';
const UNKNOWN_PRICE = 'price_unknown';

function item(id: string, priceId: string, quantity = 1): Stripe.SubscriptionItem {
  return { id, price: { id: priceId }, quantity } as unknown as Stripe.SubscriptionItem;
}

function subscription(items: Stripe.SubscriptionItem[]): Stripe.Subscription {
  return { id: 'sub_test', items: { data: items } } as unknown as Stripe.Subscription;
}

state.plans = [{ id: 'pro', stripePriceMonthly: PLAN_PRICE, stripePriceYearly: null }];
state.addOnCatalog = [{ sku: 'addon_m6', stripePriceId: ADDON_PRICE }];

describe('subscription item order (NG-623)', () => {
  it('plan first, add-on second: plan and add-on are both read', async () => {
    const sub = subscription([item('si_plan', PLAN_PRICE), item('si_addon', ADDON_PRICE, 2)]);
    expect(await extractPlanIdFromSubscription(sub)).toBe('pro');
    expect(await extractAddOnsFromSubscription(sub)).toEqual([
      { sku: 'addon_m6', quantity: 2, itemId: 'si_addon' },
    ]);
  });

  it('add-on first, plan second: the first item is not dropped and the plan is still found', async () => {
    const sub = subscription([item('si_addon', ADDON_PRICE, 2), item('si_plan', PLAN_PRICE)]);
    expect(await extractPlanIdFromSubscription(sub)).toBe('pro');
    expect(await extractAddOnsFromSubscription(sub)).toEqual([
      { sku: 'addon_m6', quantity: 2, itemId: 'si_addon' },
    ]);
  });

  it('a plan item alone is a plan with no add-ons', async () => {
    const sub = subscription([item('si_plan', PLAN_PRICE)]);
    expect(await extractPlanIdFromSubscription(sub)).toBe('pro');
    expect(await extractAddOnsFromSubscription(sub)).toEqual([]);
  });

  it('an unknown price is neither a plan nor an add-on: the tenant falls back to free', async () => {
    const sub = subscription([item('si_x', UNKNOWN_PRICE)]);
    expect(await extractPlanIdFromSubscription(sub)).toBe('free');
    expect(await extractAddOnsFromSubscription(sub)).toEqual([]);
  });

  it('a subscription with no items has no plan and no add-ons', async () => {
    const sub = subscription([]);
    expect(await extractPlanIdFromSubscription(sub)).toBe('free');
    expect(await extractAddOnsFromSubscription(sub)).toEqual([]);
  });
});
