// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';
import AuthCard from '@/app/[locale]/(public)/login/AuthCard';

/**
 * NG-536 (crw2 Öneri 2) — the NG-531 "new accounts are invite-only" line on the
 * sign-in and register cards must show only while SIGNUP_INVITE_ONLY is on.
 * The page passes `signupClosed` from signupInviteOnly(); this pins the card side.
 */

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
// Server actions pull in NextAuth and Prisma; the card only needs the names.
vi.mock('@/lib/actions/auth', () => ({
  loginWithCredentialsAction: vi.fn(),
  loginWithSocialAction: vi.fn(),
}));

function renderCard(signupClosed: boolean | undefined, defaultMode: 'login' | 'register') {
  return render(
    <NextIntlClientProvider locale="tr" messages={trMessages}>
      <AuthCard
        locale="tr"
        demoLoginEnabled={false}
        oauthProviders={{ google: true }}
        defaultMode={defaultMode}
        signupClosed={signupClosed}
      />
    </NextIntlClientProvider>,
  );
}

afterEach(cleanup);

describe('AuthCard signup-closed notice (NG-536)', () => {
  test.each(['login', 'register'] as const)('%s card: hidden while sign-up is open', (mode) => {
    renderCard(false, mode);
    expect(screen.queryByTestId('signup-closed-notice')).toBeNull();
    expect(screen.queryByText(trMessages.Auth.signupClosedNotice)).toBeNull();
  });

  test('hidden when the prop is absent (the default)', () => {
    renderCard(undefined, 'login');
    expect(screen.queryByTestId('signup-closed-notice')).toBeNull();
  });

  test.each(['login', 'register'] as const)('%s card: shows the notice while sign-up is invite-only', (mode) => {
    renderCard(true, mode);
    const notice = screen.getByTestId('signup-closed-notice');
    expect(notice.textContent).toBe(trMessages.Auth.signupClosedNotice);
    expect(notice.textContent).not.toBe(enMessages.Auth.signupClosedNotice);
  });
});
