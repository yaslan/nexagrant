// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';
import { CartDrawer } from '@/components/cart/CartDrawer';
import { NO_DISCOUNT_TIER } from '@/lib/billing/catalog';

/**
 * NG-690 (N-1): a cart line whose plan is sold but not in THIS billing cycle
 * (a yearly-only plan asked for monthly) used to be reported with the
 * organisation-level sentence "kuruluşunuza açık değil", which blames the wrong
 * thing. The quote now names `cycle-unpriced` for that line, the cart context
 * carries the reason through, and the drawer names the cycle. Other reasons keep
 * the existing sentence.
 *
 * The cart context is replaced by a stub that answers `getCartTotal()` with the
 * quote's shape, so the copy is what is under test.
 */

const { cartState } = vi.hoisted(() => ({ cartState: { current: null as unknown } }));
vi.mock('@/components/cart/CartContext', () => ({
  useCart: () => cartState.current,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

function setQuote(reason: string) {
  cartState.current = {
    isOpen: true,
    activeTier: NO_DISCOUNT_TIER,
    closeCart: vi.fn(),
    toggleCart: vi.fn(),
    removeFromCart: vi.fn(),
    clearCart: vi.fn(),
    getCartTotal: () => ({
      subtotalMinor: 0,
      discountMinor: 0,
      totalMinor: 0,
      currency: 'USD',
      lines: [],
      measured: true,
      unavailable: ['plan-yearly-only'],
      unavailableReasons: [{ sku: 'plan-yearly-only', reason }],
    }),
  };
}

function renderDrawer(locale: 'tr' | 'en', messages: Record<string, unknown>) {
  render(
    <NextIntlClientProvider locale={locale} messages={messages as never} timeZone="Europe/Istanbul">
      <CartDrawer locale={locale} />
    </NextIntlClientProvider>
  );
}

afterEach(() => {
  cleanup();
});

describe('cart drawer names the cycle, not the organisation, for a cycle-unpriced line (NG-690, N-1)', () => {
  test('TR: a cycle-unpriced line says the billing cycle has no price', () => {
    setQuote('cycle-unpriced');
    renderDrawer('tr', trMessages);

    const notice = screen.getByTestId('cart-unavailable');
    expect(notice.textContent).toContain('faturalama dönemi');
    expect(notice.textContent).toContain('plan-yearly-only');
    expect(notice.textContent).not.toContain('kuruluşunuza açık değil');
  });

  test('EN: a cycle-unpriced line says the billing cycle has no price', () => {
    setQuote('cycle-unpriced');
    renderDrawer('en', enMessages);

    const notice = screen.getByTestId('cart-unavailable');
    expect(notice.textContent).toContain('billing cycle');
    expect(notice.textContent).toContain('plan-yearly-only');
    expect(notice.textContent).not.toContain('not on offer to your organisation');
  });

  test('a plan refused for the organisation keeps the organisation sentence', () => {
    setQuote('not-visible');
    renderDrawer('tr', trMessages);

    const notice = screen.getByTestId('cart-unavailable');
    expect(notice.textContent).toContain('kuruluşunuza açık değil');
    expect(notice.textContent).not.toContain('faturalama dönemi');
  });
});
