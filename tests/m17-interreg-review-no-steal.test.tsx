// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import type { InterregAnalysisView } from '@/modules/m17/server/analyses';
import type { InterregResultView } from '@/modules/m17/result-view';

import { InterregReviewClient } from '@/app/[locale]/(app)/[workspace]/modules/interreg-review/client';

/**
 * NG-411 (follow-up of NG-409, crw-gnd review of PR #489, suggestion 1) — focus is moved
 * to the report heading only after a check this page ran (`focusReport`). A report that
 * arrives on page load or from the poll of a run started elsewhere must NOT take focus:
 * that would pull a user away from whatever they are doing. Nothing pinned this before;
 * removing the `focusReport` guard left the NG-409 tests green.
 */

const DOC = {
  fileName: 'call.md',
  format: 'md',
  pages: null,
  chars: 900,
  extractedAt: '2026-10-28T10:00:00.000Z',
  expiresAt: '2026-11-27T10:00:00.000Z',
};

function view(status: InterregAnalysisView['status']): InterregAnalysisView {
  return {
    id: 'a1',
    status,
    assessmentKind: 'internal_pre_assessment',
    rubric: { id: 'bsb', label: 'BSB', maxRaw: 60, passRaw: 36 },
    call: DOC,
    project: { ...DOC, fileName: 'project.txt', format: 'txt' },
    createdAt: '2026-10-28T10:00:00.000Z',
    updatedAt: '2026-10-28T10:00:00.000Z',
  };
}

const RESULT: InterregResultView = {
  analysisId: 'a1',
  assessmentKind: 'internal_pre_assessment',
  rubricId: 'bsb',
  rawScore: 37,
  maxRaw: 60,
  score100: 62,
  passesThresholds: false,
  knockouts: [],
  reportMarkdown: '## 📊 Özet\n\nmetin',
};

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

function renderClient() {
  return render(
    <NextIntlClientProvider locale="tr" messages={trMessages}>
      <InterregReviewClient />
    </NextIntlClientProvider>,
  );
}

/** One poll tick (the interval is the only faked timer), then let its fetch chain settle. */
async function tick() {
  await act(async () => {
    vi.advanceTimersByTime(5_000);
  });
}

/**
 * The report is in the DOM before its commit's effects have run (`findByTestId` returns
 * as soon as the heading exists). Let the passive effects and any focus they move run
 * before reading `document.activeElement`.
 */
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('M17 screen — a report that arrives without a check keeps focus where it is (NG-411)', () => {
  it('a finished analysis shown on page load does not take focus', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/interreg-review/analyses') return json({ analyses: [view('DONE')] });
        if (url === '/api/interreg-review/analyses/a1/result') return json({ result: RESULT });
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    renderClient();
    await screen.findByTestId('m17-report');
    await settle();
    expect(document.activeElement?.id).not.toBe('m17-report-title');
  });

  it('a report that arrives from the poll of a run started elsewhere does not take focus', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/interreg-review/analyses') return json({ analyses: [view('ANALYZING')] });
        if (url === '/api/interreg-review/analyses/a1/result') return json({ result: RESULT });
        if (url === '/api/interreg-review/analyses/a1') return json({ analysis: view('DONE') });
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    renderClient();
    await screen.findByTestId('m17-analyzing');
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));

    await tick(); // the poll sees DONE and sets the result
    expect(await screen.findByTestId('m17-report')).toBeTruthy();
    await settle();
    expect(document.activeElement?.id).not.toBe('m17-report-title');
  });
});
