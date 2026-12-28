/**
 * TASK-MUN80XIW5NPV1 (security scan TASK-MUN66T2HM4A4E O-1, O-2) — GET /api/cagrilar.
 *
 * The route used to answer anonymous callers, pass any `limit` to SEDIA (times
 * five pages, times two translation calls per title), upsert the first ten
 * topics into the shared Topic table on every request, and return the raw error
 * message in its 500 body. Each test below pins one of those fixes.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  session: { ok: true, userId: 'u-1' } as { ok: boolean; userId: string },
  searchSedia: vi.fn(),
  translate: vi.fn(async <T,>(topics: T[]) => ({ items: topics, untranslated: 0 })),
  topicUpsert: vi.fn(),
  lookupTopicTrl: vi.fn(async () => new Map<string, number | null>()),
}));

// NG-250: the NexaGrant plan gate has its own tests (gate.test.ts, bindings.test.ts,
// ng250-plan-gate.live); here it lets every caller on, as before the gate.
vi.mock('@/lib/billing/nexagrant/route-gate', () => ({ ngGateResponse: async () => null }));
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
    // NG-462 K-2: a code-shaped search also asks for its exact topic; none is found here.
    findTopicByIdentifier = async () => ({ status: 'not_found' as const });
  },
}));
vi.mock('@/lib/translation', () => ({ translateTopicsBatch: mocks.translate }));
vi.mock('@/lib/db', () => ({ prisma: { topic: { upsert: mocks.topicUpsert } } }));
// NG-46: the Topic.trl read is mocked here; its own suite is tests/calls-topic-trl.test.ts.
vi.mock('@/lib/calls-topic-trl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/calls-topic-trl')>()),
  lookupTopicTrl: mocks.lookupTopicTrl,
}));

import { GET, CAGRILAR_PER_USER_PER_MINUTE } from '@/app/api/cagrilar/route';
import { cagrilarCache, cagrilarWalkCache } from '@/lib/cagrilar-cache';
import { CALLS_SEARCH_MAX_LENGTH } from '@/lib/calls-paging';

// Each case starts with no remembered answers, so one case's search is never another's.
beforeEach(() => {
  cagrilarCache.clear();
  cagrilarWalkCache.clear();
});

const TOPIC = {
  identifier: 'HORIZON-CL5-2027-03-D5-06',
  title: 'Topic',
  status: 'OPEN',
  deadlines: [],
  sourceUrl: 'https://example.test',
};

function get(query = '') {
  return GET(new NextRequest(`http://localhost/api/cagrilar${query}`));
}

/** A SEDIA walk of `n` open topics (NG-641: the route reads the whole list, then pages it). */
function walkOf(n: number) {
  const topics = Array.from({ length: n }, (_, i) => ({
    ...TOPIC,
    identifier: `HORIZON-T-${String(i + 1).padStart(3, '0')}`,
  }));
  return { totalResults: n, pageNumber: 1, pageSize: 100, topics, rowsRead: n, schemaDrift: [], errors: [] };
}

/** The walk the route asks SEDIA for: every page, from page 1, at SEDIA's page size. */
const WALK_CALL = { startPage: 1, pageSize: 100, maxPages: 100 };

let testNo = 0;

beforeEach(() => {
  mocks.session.ok = true;
  // A user per test, so the per-user limit below never leaks between tests.
  mocks.session.userId = `u-${++testNo}`;
  mocks.searchSedia.mockReset().mockResolvedValue({ totalResults: 1, pageNumber: 1, pageSize: 20, topics: [TOPIC], rowsRead: 1, schemaDrift: [], errors: [] });
  mocks.translate.mockClear();
  mocks.topicUpsert.mockReset().mockResolvedValue({});
  mocks.lookupTopicTrl.mockReset().mockResolvedValue(new Map());
});

describe('/api/cagrilar Topic.trl (NG-46)', () => {
  test('each topic carries its stored TRL, read for the tenant of the session', async () => {
    mocks.lookupTopicTrl.mockResolvedValue(new Map([[TOPIC.identifier, 6]]));
    const body = await (await get('?lang=en')).json();
    expect(body.topics[0].trl).toBe(6);
    expect(mocks.lookupTopicTrl).toHaveBeenCalledWith('t-1', [TOPIC.identifier], expect.any(AbortSignal));
  });

  test('a topic with no stored TRL says null (shown as "unknown"), never a number', async () => {
    const body = await (await get('?lang=en')).json();
    expect(body.topics[0].trl).toBeNull();
  });
});

describe('/api/cagrilar hardening', () => {
  test('an anonymous caller gets 401 and SEDIA is never called', async () => {
    mocks.session.ok = false;
    const res = await get('?limit=1000');
    expect(res.status).toBe(401);
    expect(mocks.searchSedia).not.toHaveBeenCalled();
  });

  test('a member gets 200 and limit=1000 is clamped to 50 per page', async () => {
    const res = await get('?limit=1000&lang=tr');
    expect(res.status).toBe(200);
    expect(mocks.searchSedia).toHaveBeenCalledTimes(1);
    expect(mocks.searchSedia.mock.calls[0]![0]).toMatchObject(WALK_CALL);
    expect(await res.json()).toMatchObject({ pageSize: 50 });
  });

  // FO-42 / NG-641: the route reads the whole matching list once, then cuts the asked page from it.
  test('?page=2 returns the second slice of the whole list, from one SEDIA walk', async () => {
    mocks.searchSedia.mockResolvedValue(walkOf(45));
    const res = await get('?page=2&limit=20&lang=en');
    expect(res.status).toBe(200);
    expect(mocks.searchSedia).toHaveBeenCalledTimes(1);
    expect(mocks.searchSedia.mock.calls[0]![0]).toMatchObject(WALK_CALL);
    const body = await res.json();
    expect(body.totalResults).toBe(45);
    expect(body.totalIsUpperBound).toBe(false);
    expect(body.topics.map((t: { identifier: string }) => t.identifier)).toEqual(
      Array.from({ length: 20 }, (_, i) => `HORIZON-T-${String(i + 21).padStart(3, '0')}`)
    );
  });

  test('without ?page the first page is cut from the walk', async () => {
    await get('?lang=en');
    expect(mocks.searchSedia.mock.calls[0]![0]).toMatchObject(WALK_CALL);
  });

  // Spellings of a number that z.coerce.number() used to take: one page, many URLs.
  test.each(['0', '-3', '1.5', 'abc', '', '1001', ' 2 ', '2.0', '1e1', '0x2', '02', '+2'])(
    'page=%j is a 400 before any outbound call',
    async (page) => {
      const res = await get(`?page=${encodeURIComponent(page)}&lang=en`);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ success: false, error: 'invalid_page' });
      expect(mocks.searchSedia).not.toHaveBeenCalled();
    }
  );

  // FO-42 QA: the top of the range was only tested from the outside (1001).
  test('page=1000 is the last accepted page number and is cut from the walk (empty past the end)', async () => {
    const res = await get('?page=1000&limit=10&lang=en');
    expect(res.status).toBe(200);
    expect(mocks.searchSedia.mock.calls[0]![0]).toMatchObject(WALK_CALL);
    expect(await res.json()).toMatchObject({ success: true, topics: [], pageNumber: 1000 });
  });

  // SEDIA answers 200 with totalResults 0 past its 10 000-hit window; the page
  // would show "0 results". Measured live: 200x50 answers, 201x50 is empty.
  test.each([
    ['1000', '50'],
    ['201', '50'],
    ['1000', '11'],
  ])('page=%s limit=%s is past the SEDIA window: 400, no outbound call', async (page, limit) => {
    const res = await get(`?page=${page}&limit=${limit}&lang=en`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, error: 'page_out_of_window' });
    expect(mocks.searchSedia).not.toHaveBeenCalled();
  });

  test('page=200 limit=50 (the last offset inside the window) is read', async () => {
    const res = await get('?page=200&limit=50&lang=en');
    expect(res.status).toBe(200);
    expect(mocks.searchSedia.mock.calls[0]![0]).toMatchObject(WALK_CALL);
  });

  // Past the last page the walk is the whole list: 200, empty topics, the real total kept.
  test('a page beyond the last one is 200 with an empty list and the real total', async () => {
    mocks.searchSedia.mockResolvedValue(walkOf(45));
    const res = await get('?page=52&limit=20&lang=en');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, totalResults: 45, topics: [], pageNumber: 52 });
  });

  // İNCELEME-70 D-1 (TASK-MUNVVMJDEO932): the lower bound had no test, so a
  // negative page size could reach SEDIA and every test stayed green.
  test.each(['0', '-1', '-50'])('limit=%s is raised to a page size of 1', async (limit) => {
    const res = await get(`?limit=${limit}&lang=en`);
    expect(res.status).toBe(200);
    expect(mocks.searchSedia).toHaveBeenCalledTimes(1);
    expect(mocks.searchSedia.mock.calls[0]![0]).toMatchObject(WALK_CALL);
    expect(await res.json()).toMatchObject({ pageSize: 1 });
  });

  test('a non-numeric limit is a 400 before any outbound call', async () => {
    const res = await get('?limit=zz');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, error: 'invalid_limit' });
    expect(mocks.searchSedia).not.toHaveBeenCalled();
  });

  test('a search writes nothing to the Topic table', async () => {
    const res = await get('?lang=en');
    expect(res.status).toBe(200);
    // The old write ran in a detached async block: give it every chance to fire.
    await new Promise((r) => setTimeout(r, 20));
    expect(mocks.topicUpsert).not.toHaveBeenCalled();
    const source = readFileSync(resolve(__dirname, '../../src/app/api/cagrilar/route.ts'), 'utf8');
    expect(source).not.toMatch(/from '@\/lib\/db'/);
  });

  // NG-12 (PR #322 bulgu 4): an uncapped `q` ran one SEDIA search and one translation batch per load.
  test('a search text longer than the shared cap reaches SEDIA cut to CALLS_SEARCH_MAX_LENGTH', async () => {
    const res = await get(`?lang=en&q=${'a'.repeat(CALLS_SEARCH_MAX_LENGTH + 50)}`);
    expect(res.status).toBe(200);
    expect(mocks.searchSedia.mock.calls[0]![0]).toMatchObject({ text: 'a'.repeat(CALLS_SEARCH_MAX_LENGTH) });
  });

  test('a 500 carries a fixed code, never the underlying message', async () => {
    mocks.searchSedia.mockRejectedValue(
      new Error('\nInvalid `prisma.topic.upsert()` invocation: relation "Topic" secret detail')
    );
    const res = await get('?lang=en');
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ success: false, error: 'internal_error' });
    expect(text).not.toMatch(/prisma|Topic|secret/i);
  });

  // İNCELEME-75 D-3 (TASK-MUNY0O53ITDU4): one signed-in client in a loop could
  // spend the shared SEDIA and translation quota for every tenant.
  test('a user over the per-minute limit gets 429 with Retry-After and no outbound call', async () => {
    // Distinct queries: a repeat would be answered from the cache, and the limit counts the request either way.
    for (let i = 0; i < CAGRILAR_PER_USER_PER_MINUTE; i++) expect((await get(`?lang=en&q=limit-${i}`)).status).toBe(200);
    expect(mocks.searchSedia).toHaveBeenCalledTimes(CAGRILAR_PER_USER_PER_MINUTE);

    const res = await get('?lang=en');
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ success: false, error: 'rate_limited' });
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    expect(mocks.searchSedia).toHaveBeenCalledTimes(CAGRILAR_PER_USER_PER_MINUTE);

    mocks.session.userId = 'someone-else';
    expect((await get('?lang=en')).status).toBe(200);
  });
});
