/**
 * NG-641 — route and the REAL SediaAdapter together. Only the global fetch (SEDIA's HTTP) is faked,
 * so the page loop, the envelope check and the walk cache all run as in production. A walk whose
 * page 5 keeps failing is served partial and not remembered; once page 5 recovers the whole list is
 * served, and the next request does not ask SEDIA again.
 *
 * The route's other collaborators (tenant, plan gate, translation) are mocked as in cagrilar-walk.test.ts.
 * SediaAdapter is NOT mocked here.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  userId: 'real-u-0',
  failPage5: true,
}));

vi.mock('@/lib/billing/nexagrant/route-gate', () => ({ ngGateResponse: async () => null }));
vi.mock('@/lib/tenant', () => ({
  requireTenantApi: vi.fn(async () => ({
    ok: true,
    scope: { tenantId: 't-1', userId: mocks.userId, role: 'MEMBER' },
  })),
}));
vi.mock('@/lib/translation', () => ({ translateTopicsBatch: vi.fn() }));

import { GET } from '@/app/api/cagrilar/route';
import { cagrilarCache, cagrilarWalkCache } from '@/lib/cagrilar-cache';

const OPEN_STATUS = '31094502';
const TOTAL = 500; // SEDIA counts 500 open calls: 5 pages of 100.

/** SEDIA's envelope for one page: rows first+1 .. first+100, clipped to TOTAL. */
function sediaPage(n: number) {
  const first = (n - 1) * 100;
  const rows = Array.from({ length: 100 }, (_, i) => first + i + 1)
    .filter((k) => k <= TOTAL)
    .map((k) => ({
      metadata: {
        identifier: [`HORIZON-REAL-${k}`],
        title: [`Real topic ${k}`],
        status: [OPEN_STATUS],
      },
    }));
  return { totalResults: TOTAL, results: rows };
}

const sediaFetch = vi.fn((url: string) => {
  const n = Number(new URL(url).searchParams.get('pageNumber'));
  if (n === 5 && mocks.failPage5) {
    return Promise.resolve(new Response('upstream boom', { status: 500 }));
  }
  return Promise.resolve(Response.json(sediaPage(n)));
});

/** How many SEDIA page requests reached the fetch mock for each page number so far. */
function pagesAsked(): number[] {
  return sediaFetch.mock.calls.map(([url]) => Number(new URL(url).searchParams.get('pageNumber')));
}

async function call(query: string) {
  const res = await GET(new NextRequest(`http://localhost/api/cagrilar?lang=en&${query}`));
  return { status: res.status, body: await res.json() };
}

let n = 0;
beforeEach(() => {
  cagrilarCache.clear();
  cagrilarWalkCache.clear();
  mocks.userId = `real-u-${++n}`;
  mocks.failPage5 = true;
  sediaFetch.mockClear();
  vi.stubGlobal('fetch', sediaFetch);
});

describe('GET /api/cagrilar with the real SediaAdapter (NG-641)', () => {
  test('page 5 keeps failing: 200 partial, pages 1-4 kept, not remembered; recovery gives the whole list; then no SEDIA call', async () => {
    // Request 1: page 5 fails every time. The list is served from the 400 rows read, flagged partial.
    const first = await call('status=OPEN&page=1&limit=20');
    expect(first.status).toBe(200);
    expect(first.body.partial).toBe(true);
    expect(first.body.totalIsUpperBound).toBe(true);
    expect(first.body.totalResults).toBe(400);
    expect(first.body.topics).toHaveLength(20);

    // Every page 1-5 was asked, page 5 among them (it failed, so the walk is incomplete).
    expect(new Set(pagesAsked())).toEqual(new Set([1, 2, 3, 4, 5]));
    const askedAfterFirst = sediaFetch.mock.calls.length;

    // Request 2: the partial walk was not remembered, so SEDIA is asked again. Page 5 has recovered.
    mocks.failPage5 = false;
    const second = await call('status=OPEN&page=1&limit=20');
    expect(sediaFetch.mock.calls.length).toBeGreaterThan(askedAfterFirst);
    expect(second.status).toBe(200);
    expect(second.body.partial).toBe(false);
    expect(second.body.totalIsUpperBound).toBe(false);
    expect(second.body.totalResults).toBe(TOTAL);
    expect(second.body.topics).toHaveLength(20);

    // The last page of the whole list holds the last rows SEDIA counted.
    const last = await call('status=OPEN&page=25&limit=20');
    expect(last.body.totalResults).toBe(TOTAL);
    expect(last.body.topics.map((t: { identifier: string }) => t.identifier)).toContain('HORIZON-REAL-500');

    // Request 3 (and the page-25 request above): the whole walk is remembered, SEDIA is not asked again.
    const askedAfterWhole = sediaFetch.mock.calls.length;
    const third = await call('status=OPEN&page=2&limit=20');
    expect(third.body.partial).toBe(false);
    expect(third.body.totalResults).toBe(TOTAL);
    expect(sediaFetch.mock.calls.length).toBe(askedAfterWhole);
  });
});
