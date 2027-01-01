// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import { CartProvider } from '@/components/cart/CartContext';
import PricingClient from '@/app/[locale]/(public)/pricing/PricingClient';
import { BillingClient as SettingsBillingClient } from '@/app/[locale]/(app)/[workspace]/settings/billing/BillingClient';
import { BillingClient as AdminBillingClient } from '@/app/[locale]/admin/billing/client';
import { DiscountTier, NO_DISCOUNT_TIER, findTierByCode } from '@/lib/billing/catalog';
import { type StorefrontPlan, type StorefrontPlanCards, priceStorefront } from '@/lib/billing/storefront';

/**
 * NG-662 (madde 2): the three screens that showed the raw "NONE" tier outside the cart.
 *
 * With no campaign the server answers the "NONE" tier at 0%. The pricing page printed an active-code
 * box with a copy button and "%0 indirim uygulanıyor (NONE)"; the billing settings and the admin billing
 * screen printed "Fiyatlar sunucudaki kataloğa ve NONE kampanyasına göre ... (-%0)". With a campaign running,
 * every one of those shows exactly as before. Display only: no price, discount or total is asserted to change.
 */

afterEach(() => {
  cleanup();
});

const ILK5 = findTierByCode('ILK5');
if (!ILK5) throw new Error('ILK5 is missing from the catalogue');

function withIntl(node: React.ReactElement) {
  return (
    <NextIntlClientProvider locale="tr" messages={trMessages} timeZone="Europe/Istanbul">
      <CartProvider activeTier={NO_DISCOUNT_TIER}>{node}</CartProvider>
    </NextIntlClientProvider>
  );
}

function pricing(activeTier: DiscountTier) {
  return withIntl(
    <PricingClient
      locale="tr"
      activeTier={activeTier}
      lifetimeScarcity={{ state: 'unknown' } as never}
      plans={[]}
      tierSchedule={[]}
      plansMeasured={false}
    />
  );
}

function settingsBilling(activeTier: DiscountTier, cards: StorefrontPlanCards[] = []) {
  return withIntl(
    <SettingsBillingClient
      workspace="demo"
      locale="tr"
      tenantId="tenant-demo"
      tenantName="Demo"
      currentPlanId="pro"
      currentPlanName="Pro"
      activeTier={activeTier}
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
      plans={cards}
      plansMeasured={cards.length > 0}
      pilot={null}
    />
  );
}

function adminBilling(activeTier: DiscountTier, cards: StorefrontPlanCards[] = []) {
  return withIntl(
    <AdminBillingClient
      locale="tr"
      tenantName="Demo"
      currentPlanId="pro"
      currentProvider="stripe"
      activeTier={activeTier}
      plans={cards}
      plansMeasured={cards.length > 0}
    />
  );
}

const PRO_PLAN: StorefrontPlan = {
  planId: 'pro',
  sku: 'plan-pro',
  name: 'Pro',
  visibility: 'public',
  versionId: 'pv-pro-1',
  version: 1,
  currency: 'EUR',
  monthlyListMinor: 4900,
  yearlyListMinor: 49000,
  seats: 5,
  workspaces: 1,
  aiCreditsMonthly: 100,
  modules: [],
  features: [],
};

/** One pro card priced under `activeTier`, with the list price under NO_DISCOUNT_TIER (as the server does). */
function pricingWithPlanCard(activeTier: DiscountTier) {
  return withIntl(
    <PricingClient
      locale="tr"
      activeTier={activeTier}
      lifetimeScarcity={{ state: 'unknown' } as never}
      plans={priceStorefront([PRO_PLAN], activeTier, NO_DISCOUNT_TIER)}
      tierSchedule={[]}
      plansMeasured={true}
    />
  );
}

describe('plan card coupon bar: no campaign hides "Kupon:" and the -0% badge (NG-662)', () => {
  test('no campaign: the card renders, but no "Kupon:" bar and no "-0%" badge', () => {
    render(pricingWithPlanCard(NO_DISCOUNT_TIER));

    expect(screen.getByTestId('plan-card-pro')).toBeTruthy();
    expect(screen.queryByText(/Kupon:/)).toBeNull();
    expect(screen.queryByText(/indirimli yenileme/)).toBeNull();
    expect(screen.queryByText('-0%')).toBeNull();
  });

  test('campaign running: the coupon bar names the code and its renewal rate', () => {
    render(pricingWithPlanCard(ILK5));

    expect(screen.getByText(`Kupon: ${ILK5.code}`)).toBeTruthy();
    expect(screen.getByText(`%${ILK5.percentOff} indirimli yenileme`)).toBeTruthy();
  });
});

describe('pricing page: no campaign hides the code box and the NONE discount line (NG-662)', () => {
  test('no campaign: no active-code box, no copy button, no "%0 indirim" line; the tier.NONE label stays', () => {
    render(pricing(NO_DISCOUNT_TIER));

    expect(screen.queryByTestId('active-tier-code')).toBeNull();
    expect(screen.queryByText('Aktif kupon:')).toBeNull();
    expect(screen.queryByText(/indirim uygulanıyor/)).toBeNull();
    expect(screen.queryByText(/\(NONE\)/)).toBeNull();
    expect(screen.getByText(/Kampanya yok \(liste fiyatı\)/)).toBeTruthy();
  });

  test('campaign running: the active code box, its copy button and the discount line are shown', () => {
    render(pricing(ILK5));

    expect(screen.getByTestId('active-tier-code').textContent).toBe(ILK5.code);
    expect(screen.getByText('Aktif kupon:')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Kodu kopyala' })).toBeTruthy();
    expect(screen.getByText(new RegExp(`indirim uygulanıyor \\(${ILK5.code}\\)`))).toBeTruthy();
  });
});

describe('billing settings plan card: no campaign hides the -0% badge (NG-662)', () => {
  test('no campaign: the plan card renders with its list price and no "-0%" badge', () => {
    render(settingsBilling(NO_DISCOUNT_TIER, priceStorefront([PRO_PLAN], NO_DISCOUNT_TIER, NO_DISCOUNT_TIER)));

    expect(screen.getByTestId('settings-plan-price-pro')).toBeTruthy();
    expect(screen.queryByText('-0%')).toBeNull();
  });

  test('campaign running: the plan card shows the campaign badge (-70%)', () => {
    render(settingsBilling(ILK5, priceStorefront([PRO_PLAN], ILK5, NO_DISCOUNT_TIER)));

    expect(screen.getByText(`-${ILK5.percentOff}%`)).toBeTruthy();
  });
});

describe('admin billing plan card: no campaign hides the -0% badge (NG-662)', () => {
  test('no campaign: the plan card renders with no "-0%" badge', () => {
    render(adminBilling(NO_DISCOUNT_TIER, priceStorefront([PRO_PLAN], NO_DISCOUNT_TIER, NO_DISCOUNT_TIER)));

    expect(screen.getByTestId('admin-plan-price-pro')).toBeTruthy();
    expect(screen.queryByText('-0%')).toBeNull();
  });

  test('campaign running: the plan card shows the campaign badge (-70%)', () => {
    render(adminBilling(ILK5, priceStorefront([PRO_PLAN], ILK5, NO_DISCOUNT_TIER)));

    expect(screen.getByText(`-${ILK5.percentOff}%`)).toBeTruthy();
  });
});

describe('billing settings: no campaign hides the campaign note (NG-662)', () => {
  test('no campaign: no activeTierNote or lockedTierNote line', () => {
    render(settingsBilling(NO_DISCOUNT_TIER));

    expect(screen.queryByText(/kampanyasına göre gösteriliyor/)).toBeNull();
    expect(screen.queryByText(/sabitlenmiş/)).toBeNull();
    expect(screen.queryByText(/NONE/)).toBeNull();
  });

  test('campaign running: the campaign note names the campaign and its rate', () => {
    render(settingsBilling(ILK5));

    expect(screen.getByText(new RegExp(`${ILK5.code} kampanyasına göre gösteriliyor`))).toBeTruthy();
  });
});

describe('admin billing: no campaign hides the campaign note (NG-662)', () => {
  test('no campaign: no activeTierNote line', () => {
    render(adminBilling(NO_DISCOUNT_TIER));

    expect(screen.queryByText(/kampanyasına göre gösteriliyor/)).toBeNull();
    expect(screen.queryByText(/NONE/)).toBeNull();
  });

  test('campaign running: the campaign note names the campaign and its rate', () => {
    render(adminBilling(ILK5));

    expect(screen.getByText(new RegExp(`${ILK5.code} kampanyasına göre gösteriliyor`))).toBeTruthy();
  });
});

/**
 * NG-662 (strikethrough): with no campaign the charged price IS the list price, so the struck-through
 * list price beside it would read as a discount. It is shown only with a campaign. The price row is the
 * parent of the price testid; with no campaign the price text appears once in that row.
 */
function priceRow(testId: string): Element {
  const row = screen.getByTestId(testId).parentElement;
  if (!row) throw new Error(`${testId} has no price row`);
  return row;
}

describe('list price strikethrough only with a campaign (NG-662)', () => {
  test('pricing plan card, no campaign: no line-through and the price shows once', () => {
    render(pricingWithPlanCard(NO_DISCOUNT_TIER));

    const row = priceRow('plan-price-pro');
    const price = screen.getByTestId('plan-price-pro').textContent ?? '';
    expect(row.querySelector('.line-through')).toBeNull();
    expect(row.textContent?.split(price).length).toBe(2);
  });

  test('pricing plan card, campaign running: the list price is struck through', () => {
    render(pricingWithPlanCard(ILK5));

    expect(priceRow('plan-price-pro').querySelector('.line-through')).not.toBeNull();
  });

  test('billing settings plan card, no campaign: no line-through and the price shows once', () => {
    render(settingsBilling(NO_DISCOUNT_TIER, priceStorefront([PRO_PLAN], NO_DISCOUNT_TIER, NO_DISCOUNT_TIER)));

    const row = priceRow('settings-plan-price-pro');
    const price = screen.getByTestId('settings-plan-price-pro').textContent ?? '';
    expect(row.querySelector('.line-through')).toBeNull();
    expect(row.textContent?.split(price).length).toBe(2);
  });

  test('billing settings plan card, campaign running: the list price is struck through', () => {
    render(settingsBilling(ILK5, priceStorefront([PRO_PLAN], ILK5, NO_DISCOUNT_TIER)));

    expect(priceRow('settings-plan-price-pro').querySelector('.line-through')).not.toBeNull();
  });

  test('admin billing plan card, no campaign: no line-through and the price shows once', () => {
    render(adminBilling(NO_DISCOUNT_TIER, priceStorefront([PRO_PLAN], NO_DISCOUNT_TIER, NO_DISCOUNT_TIER)));

    const row = priceRow('admin-plan-price-pro');
    const price = screen.getByTestId('admin-plan-price-pro').textContent ?? '';
    expect(row.querySelector('.line-through')).toBeNull();
    expect(row.textContent?.split(price).length).toBe(2);
  });

  test('admin billing plan card, campaign running: the list price is struck through', () => {
    render(adminBilling(ILK5, priceStorefront([PRO_PLAN], ILK5, NO_DISCOUNT_TIER)));

    expect(priceRow('admin-plan-price-pro').querySelector('.line-through')).not.toBeNull();
  });
});
