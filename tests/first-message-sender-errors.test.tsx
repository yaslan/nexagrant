// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';
import { FirstMessageSender } from '@/modules/m1/ui/FirstMessageSender';
import { moduleRefusalKey } from '@/lib/modules/refusal-key';
import type { ModuleDenyReason } from '@/lib/modules/state-machine';

const GATE_REFUSAL_REASONS: ModuleDenyReason[] = [
  'MODULE_OFF',
  'DEV_INTERNAL_ONLY',
  'PILOT_MANAGERS_ONLY',
  'PLAN_UPGRADE_REQUIRED',
  'COMING_SOON',
  'READ_ONLY_PLAN',
];

/**
 * NG-555 (Ö-2): the M1 gate answers 403 with a reason, and the sender must say why. A closed module
 * or a plan outside it (MODULE_OFF, PLAN_UPGRADE_REQUIRED) and a read-only plan (READ_ONLY_PLAN) get
 * their own sentence, not the generic "try again later". Each case drives the real component through
 * its form and a stubbed POST /api/outreach/first-message response.
 */

const FIELDS = {
  senderOrganization: 'Örnek Danışmanlık Ltd. Şti.',
  senderPerson: 'Ayşe Yılmaz, Proje Koordinatörü',
  dataSource: 'Kurumların kamuya açık web sitelerindeki iletişim bilgileri',
  purpose: 'Ortaklık ve proje konsorsiyumu daveti',
  privacyPolicyUrl: 'https://ornek.example/gizlilik',
};

function refusal(reason: string): Response {
  return {
    ok: false,
    status: 403,
    json: async () => ({ success: false, reason, module: 'M1' }),
  } as unknown as Response;
}

async function sendAndReadError(locale: 'tr' | 'en', response: Response): Promise<string> {
  vi.stubGlobal('fetch', vi.fn(async () => response));
  render(
    <NextIntlClientProvider locale={locale} messages={locale === 'tr' ? trMessages : enMessages}>
      <FirstMessageSender subject="Konu" body="Gövde" fields={FIELDS} missing={[]} />
    </NextIntlClientProvider>,
  );
  fireEvent.change(screen.getByTestId('first-message-recipient'), { target: { value: 'alici@ornek.example' } });
  fireEvent.submit(screen.getByTestId('first-message-sender'));
  const alert = await waitFor(() => screen.getByTestId('first-message-error'));
  return alert.textContent ?? '';
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('FirstMessageSender refusal copy (NG-555 Ö-2)', () => {
  it('MODULE_OFF → the module-off sentence (tr), not the generic retry line', async () => {
    const text = await sendAndReadError('tr', refusal('MODULE_OFF'));
    expect(text).toBe(trMessages.Consortium.outreach.send.error.moduleOff);
    expect(text).not.toBe(trMessages.Consortium.outreach.send.error.generic);
    expect(text).not.toMatch(/yeniden deneyin/i);
  });

  it('PLAN_UPGRADE_REQUIRED → the same module-off sentence (outside the plan)', async () => {
    const text = await sendAndReadError('tr', refusal('PLAN_UPGRADE_REQUIRED'));
    expect(text).toBe(trMessages.Consortium.outreach.send.error.moduleOff);
  });

  it('READ_ONLY_PLAN → the read-only-plan sentence (tr), naming the plan upgrade', async () => {
    const text = await sendAndReadError('tr', refusal('READ_ONLY_PLAN'));
    expect(text).toBe(trMessages.Consortium.outreach.send.error.readOnlyPlan);
    expect(text).not.toBe(trMessages.Consortium.outreach.send.error.generic);
    expect(text).not.toMatch(/yeniden deneyin/i);
  });

  it('MODULE_OFF in English → the English module-off sentence', async () => {
    const text = await sendAndReadError('en', refusal('MODULE_OFF'));
    expect(text).toBe(enMessages.Consortium.outreach.send.error.moduleOff);
  });

  // NG-570 (NG-559 N-1): every gate refusal gets the sentence of the shared key (moduleRefusalKey), the
  // same key the M8 button answers with (tests/m8-seat-candidates-form-errors.test.ts).
  it.each(GATE_REFUSAL_REASONS)('%s → the sentence of the shared refusal key', async (reason) => {
    const key = moduleRefusalKey(reason);
    expect(key).not.toBeNull();
    const text = await sendAndReadError('tr', refusal(reason));
    expect(text).toBe(trMessages.Consortium.outreach.send.error[key as 'moduleOff' | 'readOnlyPlan']);
  });

  it('an unknown reason still falls back to the generic sentence', async () => {
    const text = await sendAndReadError('tr', refusal('SOMETHING_NEW'));
    expect(text).toBe(trMessages.Consortium.outreach.send.error.generic);
  });
});
