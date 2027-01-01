// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import { CartProvider } from '@/components/cart/CartContext';
import PricingClient from '@/app/[locale]/(public)/pricing/PricingClient';
import { BillingClient as SettingsBillingClient } from '@/app/[locale]/(app)/[workspace]/settings/billing/BillingClient';
import { NO_DISCOUNT_TIER } from '@/lib/billing/catalog';
import { priceStorefront, type StorefrontPlan } from '@/lib/billing/storefront';

/**
 * NG-702 — two faults on the billing screens, both checked on the real components.
 *
 * (2) A plan with no monthly price printed "~%0 daha ucuz" on the yearly figure:
 *     the saving was 0 and the sentence was still drawn. The yearly-only card must
 *     state the yearly total and no comparison; the plan sold on both cycles keeps
 *     its real saving.
 * (1) The settings panel's "current plan" figure printed the raw plan id
 *     (`tto-edition`). It must show the plan's name, and when there is no name it
 *     must say so instead of printing the id.
 */

afterEach(() => {
  cleanup();
});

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
const PRO: StorefrontPlan = {
  ...YEARLY_ONLY,
  planId: 'pro',
  sku: 'plan-pro',
  name: 'Pro',
  monthlyListMinor: 8_700,
  yearlyListMinor: 74_700,
};

function withIntl(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="tr" messages={trMessages} timeZone="Europe/Istanbul">
      <CartProvider activeTier={NO_DISCOUNT_TIER}>{node}</CartProvider>
    </NextIntlClientProvider>
  );
}

describe('pricing page: a yearly note never claims a saving it cannot measure (NG-702)', () => {
  test('a yearly-only plan states the yearly total with no "daha ucuz" sentence; a plan on both cycles keeps its saving', () => {
    const cards = priceStorefront([YEARLY_ONLY, PRO], NO_DISCOUNT_TIER, NO_DISCOUNT_TIER);
    render(
      withIntl(
        <PricingClient
          locale="tr"
          activeTier={NO_DISCOUNT_TIER}
          lifetimeScarcity={{ kind: 'unknown', cap: 100 }}
          plans={cards}
          tierSchedule={[]}
          plansMeasured
        />
      )
    );

    // Exactly one comparison on the page: the Pro card. The yearly-only card has none.
    const comparisons = screen.getAllByText(/daha ucuz/);
    expect(comparisons).toHaveLength(1);
    expect(comparisons[0]?.textContent).toMatch(/~%28 daha ucuz/);
    expect(screen.getAllByText(/tek seferde ödenir/).length).toBeGreaterThanOrEqual(1);
    expect(document.body.textContent).not.toMatch(/~%0 daha ucuz/);
  });
});

describe('settings billing: the current plan is shown by name (NG-702)', () => {
  function settings(currentPlanName: string | null) {
    return withIntl(
      <SettingsBillingClient
        workspace="demo"
        locale="tr"
        tenantId="tenant-demo"
        tenantName="Demo"
        currentPlanId="tto-edition"
        currentPlanName={currentPlanName}
        activeTier={NO_DISCOUNT_TIER}
        priceLocked={false}
        lifetimeScarcity={{ state: 'unknown' } as never}
        entitlements={{
          allowedModules: null,
          seats: null,
          usedSeats: null,
          workspaces: null,
          usedWorkspaces: null,
          aiCreditsMonthly: null,
          aiCreditsRemaining: null,
        }}
        invoices={[]}
        invoicesMeasured={true}
        buyerIdentity={null}
        plans={[]}
        plansMeasured={false}
        pilot={null}
      />
    );
  }

  test('a plan that is no longer for sale shows its name, not its id', () => {
    render(settings('TTO Edition'));
    expect(screen.getAllByText('TTO Edition').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('tto-edition')).toBeNull();
  });

  test('with no name to show, the panel says the name is unavailable rather than printing the id', () => {
    render(settings(null));
    expect(screen.getAllByText(trMessages.billingPanels.settings.metricPlanUnnamed).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('tto-edition')).toBeNull();
  });
});
