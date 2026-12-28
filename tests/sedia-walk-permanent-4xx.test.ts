/**
 * NG-644 — a SEDIA page that answers a permanent 4xx (our request refused, e.g. 404 or 403) is not
 * asked again: the same refusal comes back. 408 and 429 ask for another try, and so does a 5xx.
 * Runs the calls route's parallel walk (concurrency > 1), where the single page retry lives.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { SediaAdapter } from '@/lib/adapters/sedia';

const TOTAL = 1065;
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

/** Page `failPage` answers `status` on every try; the other pages answer normally. */
function sediaFailingPage(failPage: number, status: number) {
  const asked: number[] = [];
  const fn = vi.fn((url: string) => {
    const n = Number(new URL(url).searchParams.get('pageNumber'));
    asked.push(n);
    const body = n === failPage ? new Response('refused', { status, statusText: 'x' }) : Response.json(pageBody(n));
    return Promise.resolve(body);
  });
  return { fn, asked };
}

async function walk() {
  return new SediaAdapter().searchSedia({
    pageSize: PAGE,
    startPage: 1,
    maxPages: 11,
    concurrency: 4,
    ...ONE_TRY,
  });
}

describe('SEDIA parallel walk: which failed pages are asked again', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('a permanent 404 is asked once, not twice', async () => {
    const { fn, asked } = sediaFailingPage(5, 404);
    vi.stubGlobal('fetch', fn);
    const result = await walk();
    expect(asked.filter((n) => n === 5)).toHaveLength(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^Page 5 fetch error: HTTP 404/);
  });

  test('a permanent 403 is asked once, not twice', async () => {
    const { fn, asked } = sediaFailingPage(5, 403);
    vi.stubGlobal('fetch', fn);
    await walk();
    expect(asked.filter((n) => n === 5)).toHaveLength(1);
  });

  test('a 429 is asked again (two tries in the walk)', async () => {
    const { fn, asked } = sediaFailingPage(5, 429);
    vi.stubGlobal('fetch', fn);
    await walk();
    expect(asked.filter((n) => n === 5)).toHaveLength(2);
  });

  test('a 408 is asked again (two tries in the walk)', async () => {
    const { fn, asked } = sediaFailingPage(5, 408);
    vi.stubGlobal('fetch', fn);
    await walk();
    expect(asked.filter((n) => n === 5)).toHaveLength(2);
  });

  test('a 503 is asked again (two tries in the walk)', async () => {
    const { fn, asked } = sediaFailingPage(5, 503);
    vi.stubGlobal('fetch', fn);
    await walk();
    expect(asked.filter((n) => n === 5)).toHaveLength(2);
  });
});
