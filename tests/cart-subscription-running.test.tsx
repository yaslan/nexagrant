// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import enMessages from '../messages/en.json';
import trMessages from '../messages/tr.json';
import { CartProvider } from '@/components/cart/CartContext';
import { CartDrawer } from '@/components/cart/CartDrawer';
import { NO_DISCOUNT_TIER } from '@/lib/billing/catalog';

/**
 * NG-699 (review B-1) — a tenant with a running subscription is refused a second plan. The cart
 * says why in the visitor's language, not with the server's English word.
 */
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const SERVER_WORD = 'The workspace already has a running subscription';

/** What `/api/billing/quote` answers; the cart offers payment only for a priced line. */
const QUOTE = {
  currency: 'USD',
  subtotalMinor: 100,
  discountMinor: 0,
  totalMinor: 100,
  unavailable: [],
  lines: [
    {
      sku: 'plan-ultra',
      name: 'Ultra',
      kind: 'plan',
      billingCycle: 'monthly',
      quantity: 1,
      currency: 'USD',
      amountMinor: 100,
      listAmountMinor: 100,
      totalMinor: 100,
      percentOff: 0,
      campaignCode: 'NONE',
    },
  ],
};

beforeEach(() => {
  // jsdom has no Storage here; the cart only reads and writes its own key.
  const entries = new Map([
    [
      'fonbridge_cart_items_v2',
      JSON.stringify([{ sku: 'plan-ultra', name: 'Ultra', quantity: 1, billingCycle: 'monthly', type: 'plan' }]),
    ],
  ]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => void entries.set(key, value),
    removeItem: (key: string) => void entries.delete(key),
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('/api/billing/checkout')
        ? Response.json({ error: SERVER_WORD, code: 'SUBSCRIPTION_RUNNING' }, { status: 403 })
        : Response.json(QUOTE)
    )
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test.each([
  ['tr', trMessages, /süren bir aboneliği var.*uygulama içinden yapılamıyor.*iletişime geçin/],
  ['en', enMessages, /already has a running subscription.*not available in the app.*contact us/],
] as const)('%s: the cart says why the plan is not sold', async (locale, messages, reason) => {
  const cart = messages.billingPanels.cart;
  render(
    <NextIntlClientProvider locale={locale} messages={messages} timeZone="Europe/Istanbul">
      <CartProvider activeTier={NO_DISCOUNT_TIER}>
        <CartDrawer locale={locale} />
      </CartProvider>
    </NextIntlClientProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: cart.open }));
  fireEvent.click(await screen.findByRole('button', { name: cart.proceed }));

  const shown = await screen.findByTestId('cart-checkout-error');
  expect(shown.textContent).toMatch(reason);
  expect(shown.textContent).not.toContain(SERVER_WORD);
  expect(shown.textContent).not.toMatch(/portal/i);
});
