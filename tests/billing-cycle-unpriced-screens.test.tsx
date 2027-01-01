// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import { DISCOUNT_TIERS, NO_DISCOUNT_TIER } from '@/lib/billing/catalog';
import {
  priceStorefront,
  priceTierSchedule,
  type StorefrontPlan,
} from '@/lib/billing/storefront';
import { BillingClient } from '@/app/[locale]/admin/billing/client';
import PricingClient from '@/app/[locale]/(public)/pricing/PricingClient';

/**
 * NG-690 (B-1, kademe tablosu): a plan with a price in ONE billing cycle only
 * (yearly here) must not draw $0,00 in the other cycle. The figure is "—", the
 * "/ay" suffix is withheld, the button is disabled, and the schedule table
 * carries "—" in the monthly column of that plan.
 *
 * Real components, real server-side pricing functions; only the cart is stubbed
 * (no provider, no network).
 */

const addToCart = vi.fn();
vi.mock('@/components/cart/CartContext', () => ({
  useCart: () => ({ addToCart, cartItems: [], isOpen: false }),
}));

const YEARLY_ONLY: StorefrontPlan = {
  planId: 'yearly-only',
  sku: 'plan-yearly-only',
  name: 'Yearly Only',
  visibility: 'public',
  versionId: 'pv_yearly_only_1',
  version: 1,
  currency: 'USD',
  monthlyListMinor: 0,
  yearlyListMinor: 74_700,
  seats: 2,
  workspaces: 1,
  aiCreditsMonthly: 100,
  modules: ['M1'],
  features: [],
};

const PRO: StorefrontPlan = { ...YEARLY_ONLY, planId: 'pro', sku: 'plan-pro', name: 'Pro', monthlyListMinor: 8_700, yearlyListMinor: 74_700 };

const cards = priceStorefront([YEARLY_ONLY, PRO], NO_DISCOUNT_TIER, NO_DISCOUNT_TIER);
const tierSchedule = priceTierSchedule([YEARLY_ONLY, PRO], DISCOUNT_TIERS);

afterEach(() => {
  cleanup();
  addToCart.mockReset();
});

describe('admin billing screen: an unpriced cycle is not drawn at $0 (NG-690, B-1)', () => {
  function renderAdmin() {
    return render(
      <NextIntlClientProvider locale="tr" messages={trMessages} timeZone="Europe/Istanbul">
        <BillingClient
          locale="tr"
          tenantName="Demo"
          currentPlanId="pro"
          currentProvider="stripe"
          activeTier={NO_DISCOUNT_TIER}
          plans={cards}
          plansMeasured
        />
      </NextIntlClientProvider>
    );
  }

  test('the monthly view of a yearly-only plan shows "—", no "/ay", a disabled button, and cannot add to cart', () => {
    renderAdmin();
    fireEvent.click(screen.getByRole('button', { name: trMessages.billingPanels.admin.cycleMonthly }));

    const card = screen.getByTestId('admin-plan-card-yearly-only');
    expect(screen.getByTestId('admin-plan-price-yearly-only').textContent).toBe('—');
    expect(card.textContent).not.toContain('/ay');
    expect(card.textContent).not.toMatch(/0,00/);
    expect(card.textContent).toContain(trMessages.billingPanels.pricing.cycleNotOffered);

    const button = within(card).getByRole('button');
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(addToCart).not.toHaveBeenCalled();
  });

  test('the priced cycle of the same plan is still shown and sellable', () => {
    renderAdmin();
    const card = screen.getByTestId('admin-plan-card-yearly-only');
    expect(screen.getByTestId('admin-plan-price-yearly-only').textContent).not.toBe('—');
    expect((within(card).getByRole('button') as HTMLButtonElement).disabled).toBe(false);
  });

  // NG-702: the yearly note of a plan with no monthly price stated "~%0 daha ucuz" (a saving of
  // nothing). The card is scoped so the PRO card's real saving on the same screen cannot hide it.
  test('the yearly view of a yearly-only plan states the total and no saving claim (NG-702)', () => {
    renderAdmin();
    const card = screen.getByTestId('admin-plan-card-yearly-only');
    expect(card.textContent).toContain('tek seferde ödenir');
    expect(card.textContent).not.toMatch(/daha ucuz/);
    expect(card.textContent).not.toMatch(/~%0/);
  });
});

describe('pricing page tier schedule: an unpriced monthly column is "—", not $0 (NG-690)', () => {
  test('the yearly-only plan column reads "—" in every tier row; the priced plan keeps its figure', () => {
    render(
      <NextIntlClientProvider locale="tr" messages={trMessages} timeZone="Europe/Istanbul">
        <PricingClient
          locale="tr"
          activeTier={NO_DISCOUNT_TIER}
          lifetimeScarcity={{ kind: 'unknown', cap: 100 }}
          plans={cards}
          tierSchedule={tierSchedule}
          plansMeasured
        />
      </NextIntlClientProvider>
    );

    const table = screen.getByRole('table');
    const bodyRows = within(table).getAllByRole('row').slice(1);
    expect(bodyRows.length).toBeGreaterThan(0);
    for (const row of bodyRows) {
      const cells = within(row).getAllByRole('cell');
      // Columns: tier, rate, code, then one per plan in order (yearly-only, pro), then status.
      expect(cells[3]?.textContent).toBe('—');
      expect(cells[4]?.textContent).not.toBe('—');
      expect(cells[4]?.textContent).not.toMatch(/^\s*\$?0[.,]00/);
    }
  });

  test('the Ultra comparison box is withheld when Ultra has no yearly price, rather than set against $0,00', () => {
    const ultraMonthlyOnly: StorefrontPlan = {
      ...PRO,
      planId: 'ultra',
      sku: 'plan-ultra',
      name: 'Ultra',
      monthlyListMinor: 14_700,
      yearlyListMinor: 0,
    };
    const ultraCards = priceStorefront([ultraMonthlyOnly], NO_DISCOUNT_TIER, NO_DISCOUNT_TIER);
    render(
      <NextIntlClientProvider locale="tr" messages={trMessages} timeZone="Europe/Istanbul">
        <PricingClient
          locale="tr"
          activeTier={NO_DISCOUNT_TIER}
          lifetimeScarcity={{ kind: 'unknown', cap: 100 }}
          plans={ultraCards}
          tierSchedule={priceTierSchedule([ultraMonthlyOnly], DISCOUNT_TIERS)}
          plansMeasured
        />
      </NextIntlClientProvider>
    );
    expect(screen.queryByText(trMessages.billingPanels.pricing.compareTitle)).toBeNull();
  });
});
