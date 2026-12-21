// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';

/**
 * NG-589 / NG-602 / NG-603 — what the evidence screen shows and sends.
 *
 * - NG-589: the upload modal opens with no category; the upload button stays disabled and a
 *   submit is refused in the browser until one of the eight is chosen. The chosen code is what
 *   the presign and the confirm receive, and the browser no longer sends a `kind`.
 *   A row whose category is not one of the eight is shown as uncategorised, not as CAT-03.
 * - NG-602: on the last valid day (daysLeft 0) the badge says so instead of "0 days left".
 * - NG-603 R-1: a VALID row with no verifiedAt is painted "Unverified", not "Valid".
 */

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => null) }));
vi.mock('@/lib/db', () => {
  const unreachable = () => {
    throw new Error('the screen test must not reach the database');
  };
  return {
    prisma: new Proxy({}, { get: unreachable }),
    withTenant: vi.fn(async () => unreachable()),
    withTenantLockPool: vi.fn(async () => unreachable()),
  };
});
vi.mock('@/app/[locale]/(app)/[workspace]/evidence/actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/[locale]/(app)/[workspace]/evidence/actions')>();
  return {
    ...actual,
    getPresignedUploadUrlAction: vi.fn(async () => ({
      success: true as const,
      uploadUrl: 'http://store.test/put',
      objectKey: 't-1/incoming/00000001_belge.pdf',
      contentType: 'application/pdf',
    })),
    confirmEvidenceUploadAction: vi.fn(async () => ({ success: true as const, evidence: null })),
  };
});

import {
  confirmEvidenceUploadAction,
  getPresignedUploadUrlAction,
} from '@/app/[locale]/(app)/[workspace]/evidence/actions';
import EvidenceClient, { type EvidenceItemData } from '@/app/[locale]/(app)/[workspace]/evidence/evidence-client';
import { calendarDay, validUntilFromInput } from '@/lib/evidence-status';

const LOCALES = [
  ['tr', trMessages],
  ['en', enMessages],
] as const;
type Messages = (typeof LOCALES)[number][1];

const DAY = 24 * 3600 * 1000;

const LAST_DAY_CLOCKS = [
  ['2026-12-20 10:00 UTC (Istanbul afternoon)', '2026-12-20T10:00:00Z'],
  ['2026-12-20 22:30 UTC (Istanbul already 21 Dec)', '2026-12-20T22:30:00Z'],
] as const;

function show(locale: 'tr' | 'en', messages: Messages, initialData: EvidenceItemData[] = []) {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <EvidenceClient initialData={initialData} locale={locale} />
    </NextIntlClientProvider>
  );
}

function openModalWithFile(view: ReturnType<typeof show>, locale: 'tr' | 'en') {
  fireEvent.click(view.getByRole('button', { name: locale === 'tr' ? 'Yeni Belge Yükle (R2)' : 'Upload Evidence (R2)' }));
  const input = view.container.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(['%PDF-1.4'], 'belge.pdf', { type: 'application/pdf' })] } });
  return input;
}

beforeEach(() => {
  vi.mocked(getPresignedUploadUrlAction).mockClear();
  vi.mocked(confirmEvidenceUploadAction).mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('NG-589: the category has to be chosen', () => {
  test('tr and en both carry the new texts', () => {
    for (const m of [trMessages, enMessages]) {
      expect(m.Evidence.category.placeholder.length).toBeGreaterThan(3);
      expect(m.Evidence.category.none.length).toBeGreaterThan(3);
      expect(m.Evidence.upload.error.category_required.length).toBeGreaterThan(10);
      expect(m.Evidence.badge.lastDay.length).toBeGreaterThan(3);
    }
  });

  test.each(LOCALES)('%s: the modal opens empty, the button is disabled and a submit sends nothing', async (locale, messages) => {
    const view = show(locale, messages);
    const input = openModalWithFile(view, locale);

    const select = view.getByTestId('evidence-upload-category') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(select.required).toBe(true);
    expect(select.selectedOptions[0]?.textContent).toBe(messages.Evidence.category.placeholder);
    expect((view.getByTestId('evidence-upload-submit') as HTMLButtonElement).disabled).toBe(true);

    // Even a forced submit (Enter in a field) does not reach the server.
    fireEvent.submit(input.closest('form')!);
    const banner = await view.findByTestId('evidence-upload-error');
    expect(banner.textContent).toContain(messages.Evidence.upload.error.category_required);
    expect(getPresignedUploadUrlAction).not.toHaveBeenCalled();
    expect(confirmEvidenceUploadAction).not.toHaveBeenCalled();
  });

  test.each(LOCALES)('%s: the chosen code is sent to presign and confirm, and no kind', async (locale, messages) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
    const view = show(locale, messages);
    const input = openModalWithFile(view, locale);

    fireEvent.change(view.getByTestId('evidence-upload-category'), { target: { value: 'CAT-05' } });
    expect((view.getByTestId('evidence-upload-submit') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.submit(input.closest('form')!);

    await waitFor(() => expect(confirmEvidenceUploadAction).toHaveBeenCalledTimes(1));
    expect(vi.mocked(getPresignedUploadUrlAction).mock.calls[0]?.[0]).toBe('CAT-05');
    const sent = vi.mocked(confirmEvidenceUploadAction).mock.calls[0]![0];
    expect(sent.category).toBe('CAT-05');
    expect(sent).not.toHaveProperty('kind');
  });

  test.each(LOCALES)('%s: a row with a legacy cat-0x kind and no category is shown as uncategorised', (locale, messages) => {
    const view = show(locale, messages, [{ id: 'e-1', title: 'Eski belge', kind: 'cat-03', category: undefined, status: 'UNVERIFIED' }]);
    const icon = view.getByTestId('evidence-card-category');
    expect(icon.getAttribute('data-category')).toBe('');
    expect(icon.getAttribute('title')).toBe(messages.Evidence.category.none);
  });
});

describe('NG-603 R-1 / NG-602: the badge', () => {
  const badgeText = (view: ReturnType<typeof show>) => view.getByTestId('evidence-badge');

  test.each(LOCALES)('%s: VALID with no verifiedAt is painted Unverified', (locale, messages) => {
    const view = show(locale, messages, [
      { id: 'e-1', title: 'Belge', category: 'CAT-03', status: 'VALID', verifiedAt: null, validUntil: new Date(Date.now() + 365 * DAY) },
    ]);
    expect(badgeText(view).getAttribute('data-badge-kind')).toBe('UNVERIFIED');
    expect(badgeText(view).textContent).toContain(messages.Evidence.badge.unverified);
    expect(badgeText(view).textContent).not.toContain(messages.Evidence.badge.valid);
  });

  test.each(LOCALES)('%s: VALID with a verifiedAt stays Valid', (locale, messages) => {
    const view = show(locale, messages, [
      { id: 'e-1', title: 'Belge', category: 'CAT-03', status: 'VALID', verifiedAt: new Date(), validUntil: new Date(Date.now() + 365 * DAY) },
    ]);
    expect(badgeText(view).getAttribute('data-badge-kind')).toBe('VALID');
    expect(badgeText(view).textContent).toContain(messages.Evidence.badge.valid);
  });

  // The clock is pinned: the test must not depend on when CI runs. The second instant is
  // past 21:00 UTC, when Istanbul is already on the next calendar day.
  for (const [clockName, clock] of LAST_DAY_CLOCKS) {
    describe(`clock ${clockName}`, () => {
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(clock));
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      test.each(LOCALES)('%s: the last valid day says so, not "0 days left"', (locale, messages) => {
        // Today as the badge counts it: the Istanbul calendar day, stored the way every writer
        // stores it (00:00 UTC of that day).
        const today = validUntilFromInput(calendarDay(new Date()));
        const view = show(locale, messages, [
          { id: 'e-1', title: 'Belge', category: 'CAT-03', status: 'VALID', verifiedAt: new Date(), validUntil: today },
        ]);
        expect(badgeText(view).getAttribute('data-badge-kind')).toBe('EXPIRING_SOON');
        expect(badgeText(view).textContent).toContain(messages.Evidence.badge.lastDay);
        expect(badgeText(view).textContent).not.toMatch(/\b0\b/);
      });
    });
  }
});
