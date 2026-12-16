/**
 * NG-404 review K2-2 — GET /api/cagrilar filters by the effective status (a passed deadline is
 * CLOSED even when SEDIA still says OPEN), sends that status on, and says when `totalResults` is
 * only an upper bound. SEDIA counts by its stored status, so the count cannot follow the filter.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  searchSedia: vi.fn(),
}));

vi.mock('@/lib/billing/nexagrant/route-gate', () => ({ ngGateResponse: async () => null }));
vi.mock('@/lib/tenant', () => ({
  requireTenantApi: vi.fn(async () => ({
    ok: true,
    scope: { tenantId: 't-1', userId: `status-${Math.random()}`, role: 'MEMBER' },
  })),
}));
vi.mock('@/lib/adapters/sedia', () => ({
  SediaAdapter: class {
    searchSedia = mocks.searchSedia;
  },
}));
// Language `en` skips translation, so the test covers the filter only.
vi.mock('@/lib/translation', () => ({ translateTopicsBatch: vi.fn() }));

import { GET } from '@/app/api/cagrilar/route';
import { cagrilarCache } from '@/lib/cagrilar-cache';

const PAST = '2020-01-15T16:00:00.000Z';
const FUTURE = '2099-06-15T16:00:00.000Z';

const topic = (identifier: string, status: string, nextDeadlineAt: string | null) => ({
  identifier,
  title: identifier,
  status,
  deadlines: nextDeadlineAt ? [{ stage: 1, at: nextDeadlineAt, tz: 'Europe/Brussels' }] : [],
  nextDeadlineAt,
  sourceUrl: 'https://example.test',
});

const SEDIA_PAGE = [
  topic('open-future', 'OPEN', FUTURE),
  topic('open-past', 'OPEN', PAST),
  topic('forthcoming-past', 'FORTHCOMING', PAST),
  topic('closed-stored', 'CLOSED', FUTURE),
];

function sedia(topics: unknown[]) {
  return {
    totalResults: 1234,
    pageNumber: 1,
    pageSize: 20,
    topics,
    schemaDrift: [],
    errors: [],
  };
}

async function call(query: string) {
  const res = await GET(new NextRequest(`http://localhost/api/cagrilar?lang=en&${query}`));
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  cagrilarCache.clear();
  mocks.searchSedia.mockReset().mockResolvedValue(sedia(SEDIA_PAGE));
});

const ids = (body: { topics: Array<{ identifier: string }> }) => body.topics.map((t) => t.identifier);

describe('GET /api/cagrilar — effective status filter', () => {
  test('OPEN: drops a row whose deadline has passed, and reports the total as an upper bound', async () => {
    const { status, body } = await call('status=OPEN');
    expect(status).toBe(200);
    expect(ids(body)).toEqual(['open-future']);
    expect(body.topics[0].status).toBe('OPEN');
    expect(body.totalIsUpperBound).toBe(true);
    expect(body.totalResults).toBe(1234);
    // SEDIA is asked for OPEN only.
    expect(mocks.searchSedia.mock.calls[0]?.[0].statuses).toEqual(['31094502']);
  });

  test('CLOSED: keeps the passed-deadline rows SEDIA still labels OPEN or FORTHCOMING, read as CLOSED', async () => {
    const { body } = await call('status=CLOSED');
    expect(ids(body)).toEqual(['open-past', 'forthcoming-past', 'closed-stored']);
    expect(body.topics.every((t: { status: string }) => t.status === 'CLOSED')).toBe(true);
    expect(body.totalIsUpperBound).toBe(true);
    // SEDIA must be asked for every status, or the OPEN rows past their deadline never arrive.
    expect(mocks.searchSedia.mock.calls[0]?.[0].statuses.sort()).toEqual(['31094501', '31094502', '31094503']);
  });

  test('all three statuses: nothing is dropped, so the total is exact', async () => {
    const { body } = await call('status=OPEN,FORTHCOMING,CLOSED');
    expect(ids(body)).toEqual(['open-future', 'open-past', 'forthcoming-past', 'closed-stored']);
    expect(body.totalIsUpperBound).toBe(false);
  });

  test('a SEDIA row with no deadline stays OPEN and is kept by an OPEN filter', async () => {
    mocks.searchSedia.mockResolvedValue(sedia([topic('open-no-deadline', 'OPEN', null)]));
    const { body } = await call('status=OPEN');
    expect(ids(body)).toEqual(['open-no-deadline']);
    expect(body.topics[0].status).toBe('OPEN');
  });

  // NG-414 Ö2: the page SEDIA answered is not empty, but every row fails the effective-status
  // filter. The route must answer 200 with no topics, the SEDIA total and the upper-bound flag,
  // which is what the calls page reads as "more ahead" (calls-page emptyPageWithMoreAhead).
  test('SEDIA page of only past-deadline OPEN rows: 200, topics=[], SEDIA total, totalIsUpperBound=true', async () => {
    mocks.searchSedia.mockResolvedValue(sedia([topic('open-past-a', 'OPEN', PAST), topic('open-past-b', 'OPEN', PAST)]));
    const { status, body } = await call('status=OPEN&page=3&limit=20');
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.topics).toEqual([]);
    expect(body.totalResults).toBe(1234);
    expect(body.totalIsUpperBound).toBe(true);
    expect(body.pageNumber).toBe(1);
    expect(mocks.searchSedia.mock.calls[0]?.[0]).toMatchObject({ startPage: 3, pageSize: 20, maxPages: 1 });
  });

  // NG-414 Ö2: the window the pager stops at (lastReachablePage, 10 000 hits at size 20 = page
  // 500) is the same line the route draws: page 500 is asked of SEDIA, page 501 is refused.
  test('page 500 at size 20 is the last page SEDIA is asked for; page 501 is a 400 before any call', async () => {
    const last = await call('status=OPEN&page=500&limit=20');
    expect(last.status).toBe(200);
    expect(mocks.searchSedia.mock.calls[0]?.[0]).toMatchObject({ startPage: 500 });

    mocks.searchSedia.mockClear();
    const past = await call('status=OPEN&page=501&limit=20');
    expect(past.status).toBe(400);
    expect(past.body).toEqual({ success: false, error: 'page_out_of_window' });
    expect(mocks.searchSedia).not.toHaveBeenCalled();
  });
});
