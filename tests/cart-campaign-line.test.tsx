// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import { CartProvider } from '@/components/cart/CartContext';
import { CartDrawer } from '@/components/cart/CartDrawer';
import { DiscountTier, NO_DISCOUNT_TIER, findTierByCode } from '@/lib/billing/catalog';
import { formatMoney } from '@/lib/money';

/**
 * NG-662: the checkout summary of the cart drawer (demo mode).
 *
 * With no campaign running, the server answers the "NONE" tier at 0%. The drawer used to print
 * "NONE kampanyası ile fiyatlandı (-%0)" and "Aktif indirim katmanı: NONE (-0%)". Neither line may
 * appear without a discount. With a campaign, the "priced under" line is there. The totals are the
 * server's figures in both cases and must not change with the line.
 */

const { pushMock } = vi.hoisted(() => ({ pushMock: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: pushMock }) }));

const CART_STORAGE_KEY = 'fonbridge_cart_items_v2';
const STORED_CART = [{ sku: 'plan-pro', name: 'Pro', quantity: 1, billingCycle: 'monthly', type: 'plan' }];
const TOTAL_MINOR = 8_700;
// Same formatter the drawer uses for the tr locale: the total must read identically with and without a campaign.
const EXPECTED_TOTAL = formatMoney(TOTAL_MINOR, 'USD', 'tr');

function installLocalStorage(): void {
  const entries = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return entries.size;
    },
    clear: () => entries.clear(),
    getItem: (key: string) => entries.get(key) ?? null,
    key: (index: number) => Array.from(entries.keys())[index] ?? null,
    removeItem: (key: string) => {
      entries.delete(key);
    },
    setItem: (key: string, value: string) => {
      entries.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
}

/** What `/api/billing/quote` answers for the cart: the lines the drawer prices from (same shape as the server). */
function quoteAnswer(tier: DiscountTier) {
  return {
    currency: 'USD',
    subtotalMinor: TOTAL_MINOR,
    discountMinor: 0,
    totalMinor: TOTAL_MINOR,
    unavailable: [],
    activeTier: { code: tier.code, percentOff: tier.percentOff },
    lines: [
      {
        sku: 'plan-pro',
        name: 'Pro',
        kind: 'plan',
        billingCycle: 'monthly',
        quantity: 1,
        currency: 'USD',
        amountMinor: TOTAL_MINOR,
        listAmountMinor: TOTAL_MINOR,
        totalMinor: TOTAL_MINOR,
        percentOff: tier.percentOff,
        campaignCode: tier.code,
      },
    ],
  };
}

/** What the demo checkout answers for that cart: the server's figures and the tier it applied. */
function checkoutAnswer(tier: DiscountTier) {
  return {
    currency: 'USD',
    totalMinor: TOTAL_MINOR,
    activeTier: { code: tier.code, percentOff: tier.percentOff },
    lines: [
      {
        sku: 'plan-pro',
        name: 'Pro',
        quantity: 1,
        amountMinor: TOTAL_MINOR,
        totalMinor: TOTAL_MINOR,
        percentOff: tier.percentOff,
        campaignCode: tier.code,
      },
    ],
  };
}

beforeEach(() => {
  installLocalStorage();
  localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(STORED_CART));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** Opens the drawer, runs demo checkout, and waits for the summary to show the server's total. */
async function openSummary(activeTier: DiscountTier, answer: DiscountTier) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const body = String(input).includes('/api/billing/quote') ? quoteAnswer(answer) : checkoutAnswer(answer);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    })
  );
  render(
    <NextIntlClientProvider locale="tr" messages={trMessages} timeZone="Europe/Istanbul">
      <CartProvider activeTier={activeTier}>
        <CartDrawer locale="tr" />
      </CartProvider>
    </NextIntlClientProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Sepeti aç' }));
  fireEvent.click(await screen.findByRole('button', { name: /ödemeye geç/i }));
  return screen.findByTestId('checkout-total');
}

describe('cart drawer campaign line (NG-662)', () => {
  test('no campaign: no "priced under" line, no raw NONE code, same total', async () => {
    const total = await openSummary(NO_DISCOUNT_TIER, NO_DISCOUNT_TIER);

    expect(screen.queryByText(/kampanyası ile fiyatlandı/)).toBeNull();
    expect(screen.queryByText(/Aktif indirim katmanı/)).toBeNull();
    expect(screen.queryByText(/Kademeli indirim/)).toBeNull();
    expect(screen.queryByText(/NONE/)).toBeNull();
    expect(total.textContent).toBe(EXPECTED_TOTAL);
  });

  test('campaign running: the "priced under" line names the campaign and its rate; the total is the same', async () => {
    const ilk5 = findTierByCode('ILK5');
    if (!ilk5) throw new Error('ILK5 is missing from the catalogue');

    const total = await openSummary(ilk5, ilk5);

    expect(screen.getByText(new RegExp(`${ilk5.code} kampanyası ile fiyatlandı \\(-%${ilk5.percentOff}\\)`))).toBeTruthy();
    expect(screen.getByText(/Aktif indirim katmanı/)).toBeTruthy();
    expect(screen.getByText(new RegExp(`Kademeli indirim \\(${ilk5.code}\\)`))).toBeTruthy();
    expect(total.textContent).toBe(EXPECTED_TOTAL);
  });
});

/** Opens the drawer only (no checkout) and waits for the quote, so the cart line is rendered from it. */
async function openLines(activeTier: DiscountTier, answer: DiscountTier) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const body = String(input).includes('/api/billing/quote') ? quoteAnswer(answer) : checkoutAnswer(answer);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  render(
    <NextIntlClientProvider locale="tr" messages={trMessages} timeZone="Europe/Istanbul">
      <CartProvider activeTier={activeTier}>
        <CartDrawer locale="tr" />
      </CartProvider>
    </NextIntlClientProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Sepeti aç' }));
  await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/billing/quote'))).toBe(true));
  // The quote answer lands a tick after the fetch call; let the drawer render the priced line.
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe('cart line: no campaign shows no strikethrough and no "-0%" badge (NG-662)', () => {
  test('no campaign: the cart line shows its price once, with no line-through and no "-0%" badge', async () => {
    await openLines(NO_DISCOUNT_TIER, NO_DISCOUNT_TIER);

    const drawer = document.body;
    expect(drawer.querySelector('.line-through')).toBeNull();
    expect(screen.queryByText('-0%')).toBeNull();
  });

  test('campaign running: the cart line strikes through the list price and shows the campaign badge', async () => {
    const ilk5 = findTierByCode('ILK5');
    if (!ilk5) throw new Error('ILK5 is missing from the catalogue');

    await openLines(ilk5, ilk5);

    expect(document.body.querySelector('.line-through')).not.toBeNull();
    expect(screen.getByText(`-${ilk5.percentOff}%`)).toBeTruthy();
  });
});
