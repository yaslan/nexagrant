/**
 * NG-641 — K1's SEDIA walk never reports an incomplete list as `ok`. A failed page, or more topics
 * than the pages read, makes the status `error` with the topics read so far kept (so the job writes
 * them, and its SystemAlert stays open because resolveAlerts only runs for `ok` sources).
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { K1_SEDIA_TOTAL_BUDGET_MS, SediaAdapter } from '@/lib/adapters/sedia';

const pageBody = (n: number, pageSize: number, totalResults: number) => {
  const first = (n - 1) * pageSize + 1;
  const rows = Array.from({ length: pageSize }, (_, i) => first + i)
    .filter((k) => k <= totalResults)
    .map((k) => ({
      metadata: { identifier: [`HORIZON-T-${k}`], title: [`Topic ${k}`], status: ['31094502'] },
    }));
  return { totalResults, results: rows };
};

function sediaWith(totalResults: number, pageSize: number, failPage?: number) {
  return vi.fn((url: string) => {
    const n = Number(new URL(url).searchParams.get('pageNumber'));
    if (n === failPage) return Promise.resolve(new Response('boom', { status: 500 }));
    return Promise.resolve(Response.json(pageBody(n, pageSize, totalResults)));
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// One attempt and no backoff: a failing page fails the test at once instead of waiting out retries.
const ONE_TRY = { attempts: 1, backoffMs: [0] } as const;

describe('K1 SEDIA walk (fetchSediaTopics)', () => {
  test('a whole list is ok with every topic', async () => {
    vi.stubGlobal('fetch', sediaWith(12, 5));
    const r = await new SediaAdapter().fetchSediaTopics({ pageSize: 5, maxPages: 5, ...ONE_TRY });
    expect(r.status).toBe('ok');
    expect(r.topics).toHaveLength(12);
  });

  test('a failed page makes the list incomplete: status error, the topics read so far are kept', async () => {
    vi.stubGlobal('fetch', sediaWith(12, 5, 2));
    const r = await new SediaAdapter().fetchSediaTopics({ pageSize: 5, maxPages: 5, ...ONE_TRY });
    expect(r.status).toBe('error');
    expect(r.topics.length).toBeGreaterThan(0);
    expect(r.reason).toMatch(/SEDIA list incomplete/);
  });

  test('more topics than the pages read is incomplete: the reason gives the real count and the read count', async () => {
    // 40 topics, but 5 pages of 5 can read only 25: a truncation, not a whole list.
    vi.stubGlobal('fetch', sediaWith(40, 5));
    const r = await new SediaAdapter().fetchSediaTopics({ pageSize: 5, maxPages: 5, ...ONE_TRY });
    expect(r.status).toBe('error');
    expect(r.topics).toHaveLength(25);
    expect(r.reason).toMatch(/SEDIA list incomplete: SEDIA lists 40 topics; only 25 were read/);
  });
});

describe('K1 SEDIA walk total time budget (NG-641)', () => {
  test('the whole walk gets one 15 min deadline; when it runs out the topics read so far are kept and the list is incomplete', async () => {
    // Real AbortSignal.timeout(15 min) would make the test wait 15 min. Capture the call instead and
    // hand back a signal the test aborts itself. Per-page timeouts (10 s) pass through untouched.
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    let budget: AbortController | undefined;
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      if (ms === K1_SEDIA_TOTAL_BUDGET_MS) {
        budget = new AbortController();
        return budget.signal;
      }
      return realTimeout(ms);
    });

    const requested: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        const n = Number(new URL(url).searchParams.get('pageNumber'));
        requested.push(n);
        if (n === 3) {
          // The deadline passes while page 3 is in flight: the signal given to fetch aborts with it.
          budget?.abort(new DOMException('walk budget exhausted', 'TimeoutError'));
        }
        if (init?.signal?.aborted) {
          return Promise.reject(init.signal.reason);
        }
        return Promise.resolve(Response.json(pageBody(n, 5, 40)));
      })
    );

    try {
      const r = await new SediaAdapter().fetchSediaTopics({ pageSize: 5, maxPages: 13, ...ONE_TRY });

      // The walk asked for exactly the 15 min budget, and nothing past the cut was fetched.
      expect(timeoutSpy.mock.calls.map((c) => c[0])).toContain(15 * 60_000);
      expect(K1_SEDIA_TOTAL_BUDGET_MS).toBe(15 * 60_000);
      expect(Math.max(...requested)).toBe(3);

      // Pages 1 and 2 (10 topics) are kept; the list is reported as incomplete, not ok.
      expect(r.status).toBe('error');
      expect(r.topics).toHaveLength(10);
      expect(r.reason).toMatch(/SEDIA list incomplete/);
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});
