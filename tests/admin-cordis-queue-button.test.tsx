// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';

/**
 * NG-457 (P0 #4): the K2 status card has a "queue the import" button. It calls
 * `handleQueueK2Import` (adds the `k2-monthly-cordis` job) and never the in-request import, and
 * says whether the job was queued, was already waiting, or could not be queued.
 */

vi.mock('@/app/[locale]/admin/cordis/actions', () => ({
  handleQueueK2Import: vi.fn(),
  handleRunCordisImportAction: vi.fn(),
  handleGetK2Status: vi.fn(async () => ({ lastRun: null, rowCounts: {} })),
  handleRunCordisSync: vi.fn(),
  handleRunCordisLiveDelta: vi.fn(),
  handleTestRagQuery: vi.fn(),
}));

import { handleQueueK2Import, handleRunCordisImportAction } from '@/app/[locale]/admin/cordis/actions';
import { CordisRagAdminClient } from '@/app/[locale]/admin/cordis/client';

const METRICS = {
  totalProjectsCount: 0,
  totalEcContributionEUR: 0,
  topCountriesBreakdown: [],
  averageGrantPerProjectEUR: 0,
  lastSyncTimestamp: '2026-12-01T04:00:00Z',
};

function renderClient(locale: 'tr' | 'en') {
  const messages = locale === 'tr' ? trMessages : enMessages;
  render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <CordisRagAdminClient metrics={METRICS} initialK2Status={{ lastRun: null, rowCounts: {} }} />
    </NextIntlClientProvider>
  );
  return messages.adminCordis.k2;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Admin CORDIS: queue the K2 import (NG-457)', () => {
  test.each(['tr', 'en'] as const)('%s: queued → the queued sentence, no in-request import', async (locale) => {
    vi.mocked(handleQueueK2Import).mockResolvedValueOnce({ ok: true, added: true, month: '2026-12' });
    const k2 = renderClient(locale);

    fireEvent.click(screen.getByRole('button', { name: k2.queueImport }));

    const box = await screen.findByTestId('k2-queue-result');
    expect(box.textContent).toBe(k2.queued.replace('{month}', '2026-12'));
    expect(handleQueueK2Import).toHaveBeenCalledTimes(1);
    expect(handleRunCordisImportAction).not.toHaveBeenCalled();
  });

  test('a job already waiting → "already queued", not a second success', async () => {
    vi.mocked(handleQueueK2Import).mockResolvedValueOnce({ ok: true, added: false, month: '2026-12' });
    const k2 = renderClient('tr');

    fireEvent.click(screen.getByRole('button', { name: k2.queueImport }));

    expect((await screen.findByTestId('k2-queue-result')).textContent).toBe(k2.alreadyQueued);
  });

  test('queue unreachable (code or thrown) → the failure sentence as an alert', async () => {
    vi.mocked(handleQueueK2Import)
      .mockResolvedValueOnce({ ok: false, error: 'enqueue_failed' })
      .mockRejectedValueOnce(new Error('ECONNREFUSED secret'));
    const k2 = renderClient('tr');
    const button = screen.getByRole('button', { name: k2.queueImport });

    fireEvent.click(button);
    expect((await screen.findByRole('alert')).textContent).toBe(k2.queueFailed);

    fireEvent.click(button);
    await vi.waitFor(() => expect(handleQueueK2Import).toHaveBeenCalledTimes(2));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(k2.queueFailed);
    expect(alert.textContent).not.toContain('secret');
  });
});
