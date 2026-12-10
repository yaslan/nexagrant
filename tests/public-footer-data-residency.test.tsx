// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';
import PublicFooter from '@/components/PublicFooter';
import { PRIVACY_LISTS, PRIVACY_TABLES } from '@/app/[locale]/(public)/privacy/structure';

/**
 * NG-530 — the footer said the database is hosted in Türkiye (Vulut). Production moved to a
 * Hostinger VPS (NG-444), so the claim was false. The footer now makes no location claim; the
 * privacy notice names the provider among the cross-border recipients.
 */
const CATALOGUES = { tr: trMessages, en: enMessages } as const;

/** The footer makes no claim about where anything is hosted. */
const HOSTING_CLAIM = /frankfurt|eu cloud|data cent(er|re)s?|veri merkez|barındır|hosted in/i;

afterEach(cleanup);

describe('public footer — data residency', () => {
  it.each(['tr', 'en'] as const)('makes no hosting-location claim (%s)', (locale) => {
    const { container } = render(
      <NextIntlClientProvider locale={locale} messages={CATALOGUES[locale]}>
        <PublicFooter locale={locale} />
      </NextIntlClientProvider>
    );

    expect(screen.getByText('256-bit AES Encryption')).toBeDefined();
    expect(container.textContent).not.toMatch(HOSTING_CLAIM);
    // usfinbridge.com was voided on 29.09.2026; the live domain is nexagrant.com.
    const mail = container.querySelector('a[href^="mailto:"]');
    expect(mail?.getAttribute('href')).toBe('mailto:info@nexagrant.com');
  });

  it.each(['tr', 'en'] as const)('the %s catalogue carries no Frankfurt / EU-cloud claim', (locale) => {
    expect(JSON.stringify(CATALOGUES[locale])).not.toMatch(/frankfurt|eu cloud/i);
  });
});

describe('privacy notice — hosting recipient', () => {
  it.each(['tr', 'en'] as const)('lists Hostinger as a cross-border recipient, not Vulut (%s)', (locale) => {
    const s5 = CATALOGUES[locale].legal.privacy.s5;
    expect(s5.rows.hostinger.recipient).toContain('Hostinger');
    expect(s5.rows.hostinger.location).toBe(locale === 'tr' ? 'Hollanda' : 'Netherlands');
    expect(PRIVACY_TABLES.s5.rows).toContain('hostinger');
    expect(PRIVACY_LISTS.s5domestic).not.toContain('hosting');
    expect(JSON.stringify(CATALOGUES[locale])).not.toMatch(/vulut/i);
  });
});
