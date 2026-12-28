/**
 * NG-462 K-2 — GET /api/cagrilar pins the call whose topic code was searched to the top of page 1.
 *
 * SEDIA ranks its own hits, so the exact call can sit on a later page. The route looks the code up
 * exactly and puts that call first on page 1, without listing it twice. Page 2+ and a search that
 * is not a code are left as they were.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  session: { ok: true, userId: 'u-1' } as { ok: boolean; userId: string },
  searchSedia: vi.fn(),
  findTopicByIdentifier: vi.fn(),
  translate: vi.fn(async <T,>(topics: T[]) => ({ items: topics, untranslated: 0 })),
}));

vi.mock('@/lib/tenant', async () => {
  const { NextResponse } = await import('next/server');
  return {
    requireTenantApi: vi.fn(async () =>
      mocks.session.ok
        ? { ok: true, scope: { tenantId: 't-1', userId: mocks.session.userId, role: 'MEMBER' } }
        : { ok: false, response: NextResponse.json({ code: 'TENANT_SCOPE_REQUIRED' }, { status: 401 }) }
    ),
  };
});
vi.mock('@/lib/adapters/sedia', () => ({
  SediaAdapter: class {
    searchSedia = mocks.searchSedia;
    findTopicByIdentifier = mocks.findTopicByIdentifier;
  },
}));
vi.mock('@/lib/translation', () => ({ translateTopicsBatch: mocks.translate }));
vi.mock('@/lib/db', () => ({ prisma: {} }));
vi.mock('@/lib/billing/nexagrant/route-gate', () => ({ ngGateResponse: async () => null }));
vi.mock('@/lib/calls-topic-trl', () => ({
  lookupTopicTrl: async () => new Map(),
  withTopicTrl: <T,>(topics: T[]) => topics,
}));

import { GET } from '@/app/api/cagrilar/route';
import { cagrilarCache, cagrilarWalkCache } from '@/lib/cagrilar-cache';

const CALL = 'HORIZON-CL5-2027-D3-01';
const EXACT = `${CALL}-05`;

const topic = (identifier: string) => ({
  identifier,
  title: `Konu ${identifier}`,
  status: 'OPEN',
  deadlines: [],
  sourceUrl: 'https://example.test',
});

/** Twenty SEDIA rows that are not the exact call. */
const page1 = Array.from({ length: 20 }, (_, i) => topic(`OTHER-${i + 1}`));

let testNo = 0;

beforeEach(() => {
  cagrilarCache.clear(); cagrilarWalkCache.clear();
  mocks.session.ok = true;
  mocks.session.userId = `pin-u-${++testNo}`;
  mocks.searchSedia.mockReset().mockResolvedValue({ totalResults: 500, pageNumber: 1, pageSize: 20, topics: page1, rowsRead: page1.length, schemaDrift: [], errors: [] });
  mocks.findTopicByIdentifier.mockReset().mockResolvedValue({ status: 'not_found' });
  mocks.translate.mockClear();
});

function get(query: string) {
  return GET(new NextRequest(`http://localhost/api/cagrilar${query}`));
}

describe('/api/cagrilar exact topic code on page 1 (NG-462 K-2)', () => {
  test('a code on a later SEDIA page is shown first on page 1', async () => {
    mocks.findTopicByIdentifier.mockResolvedValue({ status: 'found', topic: topic(EXACT) });
    const body = await (await get(`?q=${CALL}&page=1&lang=en`)).json();
    expect(body.topics[0].identifier).toBe(EXACT);
    // NG-641: the pin is the first row of the whole list (21 = SEDIA's 20 rows + the pinned call);
    // page 1 keeps its 20 places, so the last SEDIA row moves to page 2 and nothing is listed twice.
    expect(body.totalResults).toBe(21);
    expect(body.topics).toHaveLength(20);
    expect(mocks.findTopicByIdentifier).toHaveBeenCalledWith(CALL, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  test('a code already on page 1 is moved to the top and not listed twice', async () => {
    const onPage = [...page1.slice(0, 9), topic(EXACT), ...page1.slice(9, 19)];
    mocks.searchSedia.mockResolvedValue({ totalResults: 500, pageNumber: 1, pageSize: 20, topics: onPage, rowsRead: onPage.length, schemaDrift: [], errors: [] });
    mocks.findTopicByIdentifier.mockResolvedValue({ status: 'found', topic: topic(EXACT) });
    const body = await (await get(`?q=${CALL}&page=1&lang=en`)).json();
    const ids = body.topics.map((t: { identifier: string }) => t.identifier);
    expect(ids[0]).toBe(EXACT);
    expect(ids.filter((id: string) => id === EXACT)).toHaveLength(1);
    expect(ids).toHaveLength(20);
  });

  test('a code SEDIA does not know leaves page 1 as it was', async () => {
    const body = await (await get(`?q=${CALL}&page=1&lang=en`)).json();
    expect(body.topics.map((t: { identifier: string }) => t.identifier)).toEqual(page1.map((t) => t.identifier));
  });

  test('page 2 and a plain text search do no exact lookup', async () => {
    mocks.findTopicByIdentifier.mockResolvedValue({ status: 'found', topic: topic(EXACT) });
    await get(`?q=${CALL}&page=2&lang=en`);
    await get('?q=iklim&page=1&lang=en');
    expect(mocks.findTopicByIdentifier).not.toHaveBeenCalled();
  });
});
