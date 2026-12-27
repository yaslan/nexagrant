/**
 * NG-641 B1 — the calls route's whole walk reads its pages a few at a time. SEDIA is slow (2,5 s a
 * page here), and eleven pages one after another overran the 20 s budget. These tests run on fake
 * time, so "in 20 s" is the adapter's own clock, not the machine's.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { SediaAdapter } from '@/lib/adapters/sedia';

const TOTAL = 1065; // 11 pages of 100, the last one holding 65 rows (the live count on 2026-12-28)
const PAGE = 100;
const ONE_TRY = { attempts: 1, backoffMs: [0] } as const;

function pageBody(n: number) {
  const first = (n - 1) * PAGE + 1;
  const rows = Array.from({ length: PAGE }, (_, i) => first + i)
    .filter((k) => k <= TOTAL)
    .map((k) => ({
      metadata: { identifier: [`HORIZON-T-${k}`], title: [`Topic ${k}`], status: ['31094502'] },
    }));
  return { totalResults: TOTAL, results: rows };
}

interface Probe {
  inFlight: number;
  maxInFlight: number;
  asked: number[];
}

/** A SEDIA stand-in that answers each page `delayMs` later; `failPage` answers 500 instead. */
function slowSedia(delayMs: number, probe: Probe, failPage?: number) {
  return vi.fn((url: string) => {
    const n = Number(new URL(url).searchParams.get('pageNumber'));
    probe.asked.push(n);
    probe.inFlight++;
    probe.maxInFlight = Math.max(probe.maxInFlight, probe.inFlight);
    return new Promise<Response>((resolve) => {
      setTimeout(() => {
        probe.inFlight--;
        resolve(n === failPage ? new Response('boom', { status: 500 }) : Response.json(pageBody(n)));
      }, delayMs);
    });
  });
}

const newProbe = (): Probe => ({ inFlight: 0, maxInFlight: 0, asked: [] });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('SEDIA whole walk, concurrency 4 (NG-641 B1)', () => {
  test('eleven pages at 2,5 s each finish inside the 20 s budget, all rows, in page order', async () => {
    vi.useFakeTimers();
    const probe = newProbe();
    vi.stubGlobal('fetch', slowSedia(2_500, probe));

    const started = Date.now();
    let finished = false;
    const pending = new SediaAdapter()
      .searchSedia({ pageSize: PAGE, startPage: 1, maxPages: 11, concurrency: 4, ...ONE_TRY })
      .finally(() => {
        finished = true;
      });
    // Advance the clock until the walk settles, so the elapsed time is when it finished, not when the test gave up.
    while (!finished) await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    const elapsed = Date.now() - started;

    expect(result.errors).toEqual([]);
    expect(result.schemaDrift).toEqual([]);
    expect(result.totalResults).toBe(TOTAL);
    expect(result.topics).toHaveLength(TOTAL);
    // Page order is kept: the first and the last topic are where a sequential walk puts them.
    expect(result.topics[0]!.identifier).toBe('HORIZON-T-1');
    expect(result.topics[TOTAL - 1]!.identifier).toBe('HORIZON-T-1065');
    // Page 1 goes first alone (its total sets the rest); then 10 pages, four at a time: 1 + 3 waves.
    expect(probe.asked[0]).toBe(1);
    expect(probe.maxInFlight).toBe(4);
    expect(elapsed).toBeLessThan(20_000);
  });

  test('a page that fails stops the pages not yet started; the pages before it are kept, the rest are not', async () => {
    vi.useFakeTimers();
    const probe = newProbe();
    vi.stubGlobal('fetch', slowSedia(10, probe, 5));

    const pending = new SediaAdapter().searchSedia({
      pageSize: PAGE,
      startPage: 1,
      maxPages: 11,
      concurrency: 4,
      ...ONE_TRY,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await pending;

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^Page 5 fetch error: /);
    // Pages 1 to 4 are whole and kept; nothing after the failed page is taken into the list.
    expect(result.topics).toHaveLength(400);
    expect(result.topics.at(-1)!.identifier).toBe('HORIZON-T-400');
    // Pages after 5 may have been asked for before the failure arrived, but never past the first wave.
    expect(probe.asked.filter((n) => n > 8)).toEqual([]);
  });

  test('the sequential default is unchanged: one page at a time, the K1 path', async () => {
    vi.useFakeTimers();
    const probe = newProbe();
    vi.stubGlobal('fetch', slowSedia(5, probe));

    const pending = new SediaAdapter().searchSedia({ pageSize: PAGE, startPage: 1, maxPages: 11, ...ONE_TRY });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await pending;

    expect(result.topics).toHaveLength(TOTAL);
    expect(probe.maxInFlight).toBe(1);
    expect(probe.asked).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  test('a caller signal that fires mid-walk keeps the pages already read and says which were not fetched', async () => {
    vi.useFakeTimers();
    const probe = newProbe();
    vi.stubGlobal('fetch', slowSedia(2_500, probe));
    const budget = new AbortController();
    setTimeout(() => budget.abort(new DOMException('budget', 'TimeoutError')), 6_000);

    const pending = new SediaAdapter().searchSedia({
      pageSize: PAGE,
      startPage: 1,
      maxPages: 11,
      concurrency: 4,
      signal: budget.signal,
      ...ONE_TRY,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await pending;

    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.topics.length).toBeLessThan(TOTAL);
    expect(result.totalResults).toBe(TOTAL);
  });
});
