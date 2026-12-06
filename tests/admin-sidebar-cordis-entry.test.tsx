// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';

/**
 * NG-457 (P0 #4): the CORDIS import console (/admin/cordis) existed, but nothing in the Admin
 * Console linked to it, so the admin the "Aday Bul" message sends there could not find it.
 * The sidebar only renders inside the admin layout, which answers 404 to anyone who is not a
 * platform admin (src/app/[locale]/admin/layout.tsx); the entry needs no second gate.
 */

vi.mock('next/navigation', () => ({ usePathname: () => '/tr/admin/modules' }));

import AdminSidebarNav from '@/components/AdminSidebarNav';
import type { ModuleCounts } from '@/lib/modules/registry';

afterEach(cleanup);

const moduleCounts: ModuleCounts = { total: 20, active: 18, soon: 2 };

describe('Admin Console sidebar: CORDIS entry (NG-457)', () => {
  it.each(['tr', 'en'] as const)('%s: links to /<locale>/admin/cordis with its own label', (locale) => {
    const messages = locale === 'tr' ? trMessages : enMessages;
    render(
      <NextIntlClientProvider locale={locale} messages={messages}>
        <AdminSidebarNav locale={locale} moduleCounts={moduleCounts} />
      </NextIntlClientProvider>
    );

    const link = screen.getByRole('link', { name: new RegExp(messages.adminNav.cordisLabel) });
    expect(link.getAttribute('href')).toBe(`/${locale}/admin/cordis`);
    expect(link.textContent).toContain(messages.adminNav.cordisDesc);
  });
});
