// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';
import { buildMailto, mailtoDraftBody, q7FooterValues, type Q7FooterLabels } from '@/modules/m1/outreach';
import { FirstMessageDelivery } from '@/modules/m1/ui/FirstMessageDelivery';

/**
 * NG-512 (K-591294 = A): one component decides how a first-message draft leaves the screen.
 * Switch off → only the mailto link (built from the same draft), no send form.
 * Switch on → only FirstMessageSender, no mailto link. Both outreach screens render this component.
 *
 * NG-525 (K-1 = B): the mailto link is drawn only when every Q7 part is present. The draft carries the
 * Q7 footer and the refusal line. Q7 missing (or unknown) → no link, the "missing" notice instead.
 */

const SUBJECT = 'Ortaklık daveti — Şebeke esnekliği';
const BODY = 'Sayın İzmir Üniversitesi ekibi,\n\nÇağrı: HORIZON-CL5';

const Q7_FIELDS = {
  senderOrganization: 'Örnek Danışmanlık Ltd. Şti.',
  senderPerson: 'Ayşe Yılmaz, Proje Koordinatörü',
  dataSource: 'Kurumların kamuya açık web sitelerindeki iletişim bilgileri',
  purpose: 'Ortaklık ve proje konsorsiyumu daveti',
  privacyPolicyUrl: 'https://ornek.example/gizlilik',
};
const Q7_COMPLETE = { enabled: false, canSend: true, fields: Q7_FIELDS, missing: [] };
const LABELS_TR = trMessages.FirstContact.fields as Q7FooterLabels;

function render(
  locale: 'tr' | 'en',
  control: Parameters<typeof FirstMessageDelivery>[0]['control'],
  body = BODY,
): HTMLElement {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={locale === 'tr' ? trMessages : enMessages}>
      <FirstMessageDelivery subject={SUBJECT} body={body} control={control} />
    </NextIntlClientProvider>,
  );
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
}

describe('FirstMessageDelivery (NG-512 + NG-525)', () => {
  it('switch off, Q7 complete → mailto from the draft with the Q7 footer and refusal line, no send form', () => {
    const root = render('tr', Q7_COMPLETE);
    const link = root.querySelector('[data-testid="outreach-mailto"]');
    expect(link).not.toBeNull();
    const expectedDraft = mailtoDraftBody(BODY, q7FooterValues(Q7_FIELDS), LABELS_TR, trMessages.OutreachDelivery.refuseLine);
    expect(link?.getAttribute('href')).toBe(buildMailto(SUBJECT, expectedDraft));
    expect(link?.textContent).toBe('E-posta programında aç');
    expect(root.querySelector('[data-testid="first-message-sender"]')).toBeNull();
    expect(root.querySelector('[data-testid="first-message-send"]')).toBeNull();
  });

  it('switch off, Q7 complete → the href carries the privacy link (decoded) and the refusal line', () => {
    const root = render('tr', Q7_COMPLETE);
    const href = root.querySelector('[data-testid="outreach-mailto"]')?.getAttribute('href') ?? '';
    const decoded = decodeURIComponent(href.split('&body=')[1] ?? '');
    expect(decoded).toContain(`${LABELS_TR.privacyPolicyUrl}: https://ornek.example/gizlilik`);
    expect(decoded).toContain(trMessages.OutreachDelivery.refuseLine);
  });

  it('switch off, English UI: the English label', () => {
    const root = render('en', Q7_COMPLETE);
    expect(root.querySelector('[data-testid="outreach-mailto"]')?.textContent).toBe('Open in e-mail program');
  });

  // NG-525 (K-1 = B): Q7 missing or unknown → the link is not drawn; the send screen's notice names what is missing.
  for (const control of [
    null,
    undefined,
    { enabled: false, canSend: true, fields: null, missing: [] },
    { enabled: false, canSend: true, fields: { ...Q7_FIELDS, purpose: '' }, missing: ['purpose'] as const },
  ]) {
    it(`switch off, Q7 not complete (${JSON.stringify(control) ?? 'undefined'}) → no mailto link, the missing notice`, () => {
      const root = render('tr', control as Parameters<typeof FirstMessageDelivery>[0]['control']);
      expect(root.querySelector('[data-testid="outreach-mailto"]')).toBeNull();
      expect(root.querySelector('a[href^="mailto:"]')).toBeNull();
      expect(root.querySelector('[data-testid="outreach-mailto-closed"]')).not.toBeNull();
      expect(root.querySelector('[data-testid="first-message-missing"]')?.textContent).toContain('Eksik bilgiler:');
    });
  }

  it('switch off, Q7 not complete → the notice names the missing parts with their labels', () => {
    const root = render('tr', { enabled: false, canSend: true, fields: { ...Q7_FIELDS, purpose: '' }, missing: ['purpose'] });
    expect(root.querySelector('[data-testid="first-message-missing"]')?.textContent).toBe(
      `Henüz gönderilemez. Eksik bilgiler: ${LABELS_TR.purpose}`,
    );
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
  it('switch off, Q7 complete, draft longer than the mailto limit → hint instead of a link', () => {
    const root = render('tr', Q7_COMPLETE, 'Uzun paragraf. '.repeat(200));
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
