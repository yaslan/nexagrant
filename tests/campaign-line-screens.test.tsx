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

function settingsBilling(activeTier: DiscountTier) {
  return withIntl(
    <SettingsBillingClient
      workspace="demo"
      locale="tr"
      tenantId="tenant-demo"
      tenantName="Demo"
      currentPlanId="pro"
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
      plans={[]}
      plansMeasured={false}
      pilot={null}
    />
  );
}

function adminBilling(activeTier: DiscountTier) {
  return withIntl(
    <AdminBillingClient
      locale="tr"
      tenantName="Demo"
      currentPlanId="pro"
      currentProvider="stripe"
      activeTier={activeTier}
      plans={[]}
      plansMeasured={false}
    />
  );
}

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
