// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';

/**
 * NG-457 (P0 #4): "Aday Bul" with an empty CORDIS graph answered 200 and the screen did not
 * change. The action now says why the list is empty and the seat card says it out loud:
 *  - NO_TOPIC (NG-473): the opportunity's topic code is unknown; every role is told to check it and
 *    gets the opportunity link, nobody the CORDIS import link;
 *  - NO_CORDIS_DATA: a platform admin gets a link to the import console, anyone else is told to
 *    ask their administrator (they cannot open /admin);
 *  - NO_MATCH: the graph is there, nobody fits this seat.
 */

vi.mock('@/lib/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/env')>()),
  consortiumLiveDemandWeight: undefined,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock('@/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/actions', () => ({
  addSeat: vi.fn(),
  findCandidates: vi.fn(),
  assignSeat: vi.fn(),
  confirmSeat: vi.fn(),
  getConflicts: vi.fn(async () => []),
}));

import { findCandidates } from '@/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/actions';
import ConsortiumManager from '@/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/manager';

afterEach(cleanup);

const seat = {
  id: 's-1',
  tenantId: 't-1',
  opportunityId: 'o-1',
  role: null,
  roleKey: 'research',
  required: true,
  organizationId: null,
  status: 'OPEN',
};

async function pressFind(opts: {
  locale: 'tr' | 'en';
  reason: 'NO_TOPIC' | 'NO_CORDIS_DATA' | 'NO_MATCH';
  isPlatformAdmin: boolean;
}) {
  const messages = opts.locale === 'tr' ? trMessages : enMessages;
  vi.mocked(findCandidates).mockResolvedValueOnce({ candidates: [], reason: opts.reason });
  render(
    <NextIntlClientProvider locale={opts.locale} messages={messages}>
      <ConsortiumManager
        opportunityId="o-1"
        opportunityHref="/tr/ws/pipeline/o-1"
        seats={[seat]}
        candidates={[]}
        orgMap={{}}
        isPlatformAdmin={opts.isPlatformAdmin}
      />
    </NextIntlClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: new RegExp(messages.Consortium.findCandidates) }));
  return (await screen.findByTestId('seat-candidates-empty')) as HTMLElement;
}

describe('consortium "Aday Bul" empty states (NG-457)', () => {
  it.each(['tr', 'en'] as const)('%s: no CORDIS data, platform admin → message + link to /admin/cordis', async (locale) => {
    const messages = locale === 'tr' ? trMessages : enMessages;
    const box = await pressFind({ locale, reason: 'NO_CORDIS_DATA', isPlatformAdmin: true });

    expect(box.getAttribute('data-reason')).toBe('NO_CORDIS_DATA');
    expect(box.textContent).toContain(messages.Consortium.emptyState.noCordisDataAdmin);
    const link = screen.getByRole('link', { name: messages.Consortium.emptyState.openCordisAdmin });
    expect(link.getAttribute('href')).toBe(`/${locale}/admin/cordis`);
  });

  it('no CORDIS data, workspace user → "ask your administrator", no admin link', async () => {
    const box = await pressFind({ locale: 'tr', reason: 'NO_CORDIS_DATA', isPlatformAdmin: false });

    expect(box.textContent).toContain(trMessages.Consortium.partnerDataMissing);
    expect(screen.queryByRole('link', { name: trMessages.Consortium.emptyState.openCordisAdmin })).toBeNull();
  });

  it.each(['tr', 'en'] as const)('%s: topic code unknown → topic message + opportunity link, for admin too, no CORDIS link (NG-473)', async (locale) => {
    const messages = locale === 'tr' ? trMessages : enMessages;
    for (const isPlatformAdmin of [true, false]) {
      cleanup();
      const box = await pressFind({ locale, reason: 'NO_TOPIC', isPlatformAdmin });

      expect(box.getAttribute('data-reason')).toBe('NO_TOPIC');
      expect(box.textContent).toContain(messages.Consortium.emptyState.noTopic);
      expect(box.textContent).not.toContain(messages.Consortium.emptyState.noCordisDataAdmin);
      expect(screen.queryByRole('link', { name: messages.Consortium.emptyState.openCordisAdmin })).toBeNull();
      const link = screen.getByRole('link', { name: messages.Consortium.emptyState.openOpportunity });
      expect(link.getAttribute('href')).toBe('/tr/ws/pipeline/o-1');
    }
  });

  it('topic message without opportunityHref → no opportunity link', async () => {
    const messages = trMessages;
    vi.mocked(findCandidates).mockResolvedValueOnce({ candidates: [], reason: 'NO_TOPIC' });
    render(
      <NextIntlClientProvider locale="tr" messages={messages}>
        <ConsortiumManager opportunityId="o-1" seats={[seat]} candidates={[]} orgMap={{}} isPlatformAdmin />
      </NextIntlClientProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: new RegExp(messages.Consortium.findCandidates) }));
    const box = await screen.findByTestId('seat-candidates-empty');
    expect(box.textContent).toBe(messages.Consortium.emptyState.noTopic);
    expect(box.getAttribute('data-reason')).toBe('NO_TOPIC');
    expect(screen.queryByRole('link', { name: messages.Consortium.emptyState.openOpportunity })).toBeNull();
  });

  it.each(['tr', 'en'] as const)('%s: data loaded, nobody fits → the no-match sentence, not the import one', async (locale) => {
    const messages = locale === 'tr' ? trMessages : enMessages;
    const box = await pressFind({ locale, reason: 'NO_MATCH', isPlatformAdmin: true });

    expect(box.getAttribute('data-reason')).toBe('NO_MATCH');
    expect(box.textContent).toBe(messages.Consortium.emptyState.noMatch);
    expect(screen.queryByRole('link', { name: messages.Consortium.emptyState.openCordisAdmin })).toBeNull();
  });
});
