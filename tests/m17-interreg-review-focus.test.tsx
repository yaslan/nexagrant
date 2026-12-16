// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import type { InterregAnalysisView } from '@/modules/m17/server/analyses';
import type { InterregResultView } from '@/modules/m17/result-view';

import { InterregReviewClient } from '@/app/[locale]/(app)/[workspace]/modules/interreg-review/client';

/**
 * NG-409 — after a check the report heading takes focus (keyboard and screen-reader
 * users land on it). It used to be focused from a `requestAnimationFrame` queued right
 * after `setResult`: the updates are made after an `await`, so React renders them in a
 * later scheduler task, and a frame that came due first focused `null` (the heading was
 * not in the DOM yet). The e2e at m17-interreg-review.spec.ts:279 then waited 10 s for
 * a focus that never came (dev CI, 7c46b49d). Pinned here for both frame timings: a
 * frame that comes before React renders, and no frame at all.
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

/** Both files are in, no report yet; `evaluate` answers with the report. */
function stubApi() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/interreg-review/analyses') return json({ analyses: [view('READY')] });
      if (url === '/api/interreg-review/analyses/a1/evaluate' && init?.method === 'POST') return json({ result: RESULT });
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
}

function renderClient() {
  return render(
    <NextIntlClientProvider locale="tr" messages={trMessages}>
      <InterregReviewClient />
    </NextIntlClientProvider>,
  );
}

async function runCheck() {
  stubApi();
  renderClient();
  const check = await screen.findByTestId('m17-check');
  await vi.waitFor(() => expect((check as HTMLButtonElement).disabled).toBe(false));
  check.focus();
  await act(async () => {
    fireEvent.click(check);
  });
  await screen.findByTestId('m17-report');
  // Let any effect or frame queued by the commit run.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('M17 screen — focus moves to the report after a check (NG-409)', () => {
  it('a frame that comes due before React renders the report', async () => {
    // The frame runs before the scheduler task that commits the report.
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0));
      return 1;
    });
    await runCheck();
    expect(document.activeElement?.id).toBe('m17-report-title');
  });

  it('no frame at all (a hidden or throttled tab)', async () => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    await runCheck();
    expect(document.activeElement?.id).toBe('m17-report-title');
  });
});
