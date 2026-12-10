// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';
import { buildMailto } from '@/modules/m1/outreach';
import { FirstMessageDelivery } from '@/modules/m1/ui/FirstMessageDelivery';

/**
 * NG-512 (K-591294 = A): one component decides how a first-message draft leaves the screen.
 * Switch off → only the mailto link (built by buildMailto from the same draft), no send form.
 * Switch on → only FirstMessageSender, no mailto link. Both outreach screens render this component.
 */

const SUBJECT = 'Ortaklık daveti — Şebeke esnekliği';
const BODY = 'Sayın İzmir Üniversitesi ekibi,\n\nÇağrı: HORIZON-CL5';

function render(locale: 'tr' | 'en', control: Parameters<typeof FirstMessageDelivery>[0]['control']): HTMLElement {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={locale === 'tr' ? trMessages : enMessages}>
      <FirstMessageDelivery subject={SUBJECT} body={BODY} control={control} />
    </NextIntlClientProvider>,
  );
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
}

describe('FirstMessageDelivery (NG-512)', () => {
  for (const control of [null, undefined, { enabled: false, canSend: true, fields: null, missing: [] }]) {
    it(`switch off (${JSON.stringify(control) ?? 'undefined'}) → mailto from the same draft, no send form`, () => {
      const root = render('tr', control);
      const link = root.querySelector('[data-testid="outreach-mailto"]');
      expect(link).not.toBeNull();
      expect(link?.getAttribute('href')).toBe(buildMailto(SUBJECT, BODY));
      expect(link?.textContent).toBe('E-posta programında aç');
      expect(root.querySelector('[data-testid="first-message-sender"]')).toBeNull();
      expect(root.querySelector('[data-testid="first-message-send"]')).toBeNull();
    });
  }

  it('switch off, English UI: the English label', () => {
    const root = render('en', { enabled: false, canSend: true, fields: null, missing: [] });
    expect(root.querySelector('[data-testid="outreach-mailto"]')?.textContent).toBe('Open in e-mail program');
  });

  it('switch on → only the app send, no mailto link; a missing Q7 part keeps the button closed', () => {
    const root = render('tr', { enabled: true, canSend: true, fields: null, missing: ['senderOrganization'] });
    expect(root.querySelector('[data-testid="first-message-sender"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="outreach-mailto"]')).toBeNull();
    expect(root.querySelector('a[href^="mailto:"]')).toBeNull();
    expect(root.querySelector('[data-testid="first-message-missing"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="first-message-send"]')?.hasAttribute('disabled')).toBe(true);
  });

  // NG-524 (Ö-1): a role without `send_first_message` gets no send form, only the "no permission" line.
  it('switch on, canSend false → no send form and no send button; the TR "no permission" line', () => {
    const root = render('tr', { enabled: true, canSend: false, fields: null, missing: [] });
    expect(root.querySelector('[data-testid="first-message-sender"]')).toBeNull();
    expect(root.querySelector('[data-testid="first-message-send"]')).toBeNull();
    const notice = root.querySelector('[data-testid="first-message-no-permission"]');
    expect(notice?.textContent).toBe(trMessages.OutreachDelivery.noPermission);
    expect(root.querySelector('[data-testid="outreach-mailto"]')).toBeNull();
  });

  it('switch on, canSend false, English UI: the English "no permission" line', () => {
    const root = render('en', { enabled: true, canSend: false, fields: null, missing: [] });
    expect(root.querySelector('[data-testid="first-message-no-permission"]')?.textContent).toBe(
      enMessages.OutreachDelivery.noPermission,
    );
  });

  // NG-524 (Ö-2): a mailto draft above 2000 characters is not turned into a link (Outlook cuts it).
  it('switch off, draft longer than the mailto limit → hint instead of a link', () => {
    const longBody = 'Uzun paragraf. '.repeat(200);
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="tr" messages={trMessages}>
        <FirstMessageDelivery subject={SUBJECT} body={longBody} control={{ enabled: false, canSend: true, fields: null, missing: [] }} />
      </NextIntlClientProvider>,
    );
    const root = document.createElement('div');
    root.innerHTML = html;
    expect(root.querySelector('[data-testid="outreach-mailto"]')).toBeNull();
    expect(root.querySelector('a[href^="mailto:"]')).toBeNull();
    expect(root.querySelector('[data-testid="outreach-mailto-too-long"]')?.textContent).toBe(
      trMessages.OutreachDelivery.mailtoTooLong,
    );
  });

  // NG-524 fix1 (B-1): the too-long branch carries its own copy button (the consortium screen has none),
  // labelled like the partner page's button and not pointing at a button "above".
  it('too-long draft → a copy button with the draft (subject, blank line, body) and the TR label', () => {
    const longBody = 'Uzun paragraf. '.repeat(200);
    const root = render('tr', { enabled: false, canSend: true, fields: null, missing: [] });
    expect(root.querySelector('[data-testid="outreach-copy"]')).toBeNull();
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="tr" messages={trMessages}>
        <FirstMessageDelivery subject={SUBJECT} body={longBody} control={{ enabled: false, canSend: true, fields: null, missing: [] }} />
      </NextIntlClientProvider>,
    );
    const longRoot = document.createElement('div');
    longRoot.innerHTML = html;
    const button = longRoot.querySelector('[data-testid="outreach-copy"]');
    expect(button).not.toBeNull();
    expect(button?.textContent).toBe(trMessages.PartnerOutreach.copyEmail);
    expect(trMessages.OutreachDelivery.mailtoTooLong).not.toContain('Yukarıdaki');
  });

  it('too-long draft, English UI: the English copy label', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <FirstMessageDelivery subject={SUBJECT} body={'Long paragraph. '.repeat(200)} control={null} />
      </NextIntlClientProvider>,
    );
    const root = document.createElement('div');
    root.innerHTML = html;
    expect(root.querySelector('[data-testid="outreach-copy"]')?.textContent).toBe('Copy text');
    expect(enMessages.OutreachDelivery.mailtoTooLong).not.toContain('above');
  });
});
