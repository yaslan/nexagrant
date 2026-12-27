/**
 * NG-641 — K1's SEDIA walk never reports an incomplete list as `ok`. A failed page, or more topics
 * than the pages read, makes the status `error` with the topics read so far kept (so the job writes
 * them, and its SystemAlert stays open because resolveAlerts only runs for `ok` sources).
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { SediaAdapter } from '@/lib/adapters/sedia';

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
