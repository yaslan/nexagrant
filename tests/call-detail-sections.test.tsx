// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';
import { AiSummaryBox, CallDocumentsList, ChangeHistory, PrepWarning } from '@/components/calls/CallDetailSections';
import { ZonedDateTime } from '@/components/calls/ZonedDateTime';

/**
 * NG-13 (K2-3): the filled states of the call detail sections. The page passes `null` / `[]` until
 * BE-06 and BE-07 are merged, so these states had no render coverage. Each test passes real values
 * and checks what the reader sees: the draft label, the source and model version, the alert role,
 * and the history rows. The server components are awaited and rendered inside the real provider.
 */

const i18n = vi.hoisted(() => ({ locale: 'tr' as 'tr' | 'en' }));

// The server-side `getTranslations('callDetails')` reads the same catalogue the app loads.
vi.mock('next-intl/server', async () => {
  const catalogues = {
    tr: (await import('../messages/tr.json')).default,
    en: (await import('../messages/en.json')).default,
  } as const;
  return {
    getTranslations: async (namespace: string) => {
      // The catalogue is read at each lookup, not here: the test sets the locale after the
      // component has already started, and the lookups happen during its render.
      return (key: string, values?: Record<string, string | number>) => {
        const messages = catalogues[i18n.locale] as unknown as Record<string, unknown>;
        // Dotted keys (`documentKind.FAQ`) resolve through the nested catalogue, as next-intl does.
        const found = key
          .split('.')
          .reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), messages[namespace]);
        const template = typeof found === 'string' ? found : key;
        return Object.entries(values ?? {}).reduce(
          (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
          template,
        );
      };
    },
  };
});

afterEach(() => {
  cleanup();
  i18n.locale = 'tr';
});

async function renderIn(
  locale: 'tr' | 'en',
  node: Promise<React.ReactNode> | React.ReactNode,
) {
  i18n.locale = locale;
  const resolved = await node;
  return render(
    <NextIntlClientProvider locale={locale} messages={locale === 'tr' ? trMessages : enMessages}>
      {resolved}
    </NextIntlClientProvider>,
  );
}

describe('AiSummaryBox (filled)', () => {
  const summary = {
    text: 'Çağrı, iklim modellerinde açık kaynak mimarisini hedefliyor.',
    source: 'Çağrı metni (SEDIA)',
    modelVersion: 'claude-sonnet-5-5',
    generatedAt: '2026-12-01T10:00:00Z',
  };

  test('shows the summary text, the source, the model version and the generation time', async () => {
    await renderIn('tr', AiSummaryBox({ summary, locale: 'tr' }));

    const region = screen.getByRole('region', { name: 'YZ özeti' });
    expect(within(region).getByText(summary.text)).toBeTruthy();
    expect(within(region).getByText(summary.source)).toBeTruthy();
    expect(within(region).getByText(summary.modelVersion)).toBeTruthy();
    expect(within(region).getByText(/Üretilme zamanı:/)).toBeTruthy();
    // The generation instant is shown in Brussels time.
    expect(within(region).getByText(/Brüksel saati:/)).toBeTruthy();
  });

  test('is always labelled as a draft, with the not-a-decision note', async () => {
    await renderIn('tr', AiSummaryBox({ summary, locale: 'tr' }));

    const region = screen.getByRole('region', { name: 'YZ özeti' });
    expect(within(region).getByText('Taslak', { exact: true })).toBeTruthy();
    expect(within(region).getByText(/Karar metni değildir/)).toBeTruthy();
    expect(within(region).queryByText('Bu çağrı için henüz YZ özeti üretilmedi.')).toBeNull();
  });

  test('the English labels and draft badge read in English', async () => {
    await renderIn('en', AiSummaryBox({ summary, locale: 'en' }));

    const region = screen.getByRole('region', { name: 'AI summary' });
    expect(within(region).getByText('Draft', { exact: true })).toBeTruthy();
    expect(within(region).getByText(/Model version:/)).toBeTruthy();
  });
});

describe('AiSummaryBox stale note (NG-13 second stage)', () => {
  const summary = {
    text: 'Taslak metin.',
    source: 'SEDIA NG13-E2E-TOPIC-01',
    modelVersion: 'e2e-model-v1',
    generatedAt: '2026-11-30T10:00:00Z',
  };

  test('shows the older-version note when the source changed after the summary was written', async () => {
    await renderIn('tr', AiSummaryBox({ summary: { ...summary, stale: true }, locale: 'tr' }));
    const region = screen.getByRole('region', { name: 'YZ özeti' });
    expect(within(region).getByRole('note').textContent).toContain('önce üretildi');
  });

  test('shows no note for a current summary', async () => {
    await renderIn('tr', AiSummaryBox({ summary: { ...summary, stale: false }, locale: 'tr' }));
    expect(screen.queryByRole('note')).toBeNull();
  });
});

describe('CallDocumentsList (NG-13 second stage)', () => {
  const documents = [
    {
      id: 'doc-2',
      name: 'Çalışma programı 2027',
      kind: 'WORK_PROGRAMME' as const,
      sourceUrl: 'https://example.invalid/work-programme.pdf',
      storageUrl: 'https://example.invalid/archive/work-programme.pdf',
      retrievedAt: '2026-11-30T08:00:00.000Z',
    },
    {
      id: 'doc-1',
      name: 'Çağrı metni',
      kind: 'CALL_TEXT' as const,
      sourceUrl: 'https://example.invalid/call-text.pdf',
      storageUrl: null,
      retrievedAt: '2026-11-29T08:00:00.000Z',
    },
  ];

  test('lists each document with its kind, retrieval time and source link; archived copy only when stored', async () => {
    await renderIn('tr', CallDocumentsList({ documents, locale: 'tr' }));

    const items = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText('Çalışma programı')).toBeTruthy();
    // The retrieval instant is in Brussels time (08:00 UTC is 09:00 in Brussels).
    expect(items[0]!.textContent).toContain('Brüksel saati: 30 Kas 2026 09:00');
    expect(within(items[0]!).getAllByRole('link')).toHaveLength(2);
    expect(within(items[1]!).getAllByRole('link')).toHaveLength(1);
    expect(within(items[1]!).getByRole('link', { name: 'Kaynağa git' }).getAttribute('href')).toBe(
      'https://example.invalid/call-text.pdf',
    );
    // Archived copy only when stored: the work programme has a storageUrl, the call text has none.
    expect(items[0]!.textContent).toContain('Arşiv kopyası');
    expect(within(items[1]!).queryByText('Arşiv kopyası')).toBeNull();
  });

  test('shows the honest empty state and no list when no document is archived', async () => {
    await renderIn('tr', CallDocumentsList({ documents: [], locale: 'tr' }));
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.getByText('Bu çağrı için arşivlenmiş belge yok.')).toBeTruthy();
  });
});

describe('PrepWarning (filled)', () => {
  test('renders an alert with the warning title and the message', async () => {
    const message = 'Başvuru hazırlığı için 14 gün kaldı; ortak ortaklar henüz onaylanmadı.';
    await renderIn('tr', PrepWarning({ message }));

    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('Hazırlık süresi uyarısı')).toBeTruthy();
    expect(within(alert).getByText(message)).toBeTruthy();
  });

  test('renders no alert without a message', async () => {
    await renderIn('tr', PrepWarning({ message: null }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('ChangeHistory (filled)', () => {
  const entries = [
    { id: 'chg-2', at: '2026-12-02T09:30:00Z', actor: 'Ayşe Demir', change: 'Son başvuru tarihi güncellendi' },
    { id: 'chg-1', at: '2026-12-01T08:00:00Z', actor: 'Mehmet Kaya', change: 'Bütçe alanı eklendi' },
  ];

  test('lists each change as a row with its time, actor and description, in the server order', async () => {
    await renderIn('tr', ChangeHistory({ entries, locale: 'tr' }));

    const rows = within(screen.getByRole('table')).getAllByRole('row');
    // One header row plus one row per entry.
    expect(rows).toHaveLength(entries.length + 1);
    expect(within(rows[1]!).getByText('Ayşe Demir')).toBeTruthy();
    expect(within(rows[1]!).getByText('Son başvuru tarihi güncellendi')).toBeTruthy();
    expect(within(rows[2]!).getByText('Mehmet Kaya')).toBeTruthy();
    expect(within(rows[2]!).getByText('Bütçe alanı eklendi')).toBeTruthy();
    // No zone on the record: labelled UTC, never Brussels (NG-13 K2-1).
    expect(within(rows[1]!).getByText(/UTC saati:/)).toBeTruthy();
    expect(within(rows[1]!).queryByText(/Brüksel saati/)).toBeNull();
  });

  test('a change row shows the zone its record names', async () => {
    await renderIn(
      'tr',
      ChangeHistory({
        entries: [
          { id: 'chg-3', at: '2026-12-03T10:00:00Z', actor: 'Ali Veli', change: 'Tarih değişti', tz: 'Europe/Brussels' },
        ],
        locale: 'tr',
      }),
    );

    const rows = within(screen.getByRole('table')).getAllByRole('row');
    expect(within(rows[1]!).getByText(/Brüksel saati:/)).toBeTruthy();
  });

  test('shows the honest empty state and no table when there are no entries', async () => {
    await renderIn('tr', ChangeHistory({ entries: [], locale: 'tr' }));

    expect(screen.queryByRole('table')).toBeNull();
    expect(
      screen.getByText(
        'Bu çağrı için henüz kayıtlı bir değişiklik yok.',
      ),
    ).toBeTruthy();
  });
});

/**
 * NG-13 (K3-3): the deadline names the zone the record stores. Brussels keeps its own label, an
 * Istanbul record is never called "Brüksel saati", and any other zone is named by its id.
 */
describe('deadline zone label (NG-13 K3-3)', () => {
  const INSTANT = '2027-01-15T14:00:00Z';
  const renderZoned = (locale: 'tr' | 'en', zone: string | null) =>
    render(
      <NextIntlClientProvider locale={locale} messages={locale === 'tr' ? trMessages : enMessages} timeZone="UTC">
        <ZonedDateTime iso={INSTANT} zone={zone} locale={locale} />
      </NextIntlClientProvider>,
    );

  test('an Istanbul record is labelled Istanbul time, with the Istanbul wall clock', () => {
    const { container } = renderZoned('tr', 'Europe/Istanbul');
    expect(container.textContent).toContain('İstanbul saati');
    expect(container.textContent).not.toContain('Brüksel saati');
    expect(container.textContent).toContain('17:00');
    cleanup();
  });

  test('a Brussels record keeps the Brussels label', () => {
    const { container } = renderZoned('en', 'Europe/Brussels');
    expect(container.textContent).toContain('Brussels time');
    expect(container.textContent).toContain('15:00');
    cleanup();
  });

  test('another zone is named by its id, and a missing zone is shown as UTC', () => {
    const tokyo = renderZoned('en', 'Asia/Tokyo');
    expect(tokyo.container.textContent).toContain('Asia/Tokyo time');
    cleanup();
    const none = renderZoned('en', null);
    expect(none.container.textContent).toContain('UTC time');
    cleanup();
  });
});
