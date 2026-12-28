/**
 * NG-641 — the whole-list walk. A walk with a failed or cut-off page is served but marked partial,
 * its count is not exact, and it is never remembered. A whole walk is remembered, so a page change
 * costs no new SEDIA call.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  searchSedia: vi.fn(),
  userId: 'walk-u-0',
}));

vi.mock('@/lib/billing/nexagrant/route-gate', () => ({ ngGateResponse: async () => null }));
vi.mock('@/lib/tenant', () => ({
  requireTenantApi: vi.fn(async () => ({
    ok: true,
    scope: { tenantId: 't-1', userId: mocks.userId, role: 'MEMBER' },
  })),
}));
vi.mock('@/lib/adapters/sedia', () => ({
  SediaAdapter: class {
    searchSedia = mocks.searchSedia;
  },
}));
vi.mock('@/lib/translation', () => ({ translateTopicsBatch: vi.fn() }));

import { GET } from '@/app/api/cagrilar/route';
import { cagrilarCache, cagrilarWalkCache } from '@/lib/cagrilar-cache';

const topic = (identifier: string) => ({
  identifier,
  title: identifier,
  status: 'OPEN',
  deadlines: [],
  nextDeadlineAt: '2099-06-15T16:00:00.000Z',
  sourceUrl: 'https://example.test',
});

function walk(topics: unknown[], totalResults: number, errors: string[] = []) {
  return { totalResults, pageNumber: 1, pageSize: 100, topics, rowsRead: topics.length, schemaDrift: [], errors };
}

async function call(query: string) {
  const res = await GET(new NextRequest(`http://localhost/api/cagrilar?lang=en&${query}`));
  return { status: res.status, body: await res.json() };
}

let n = 0;
beforeEach(() => {
  cagrilarCache.clear();
  cagrilarWalkCache.clear();
  // A fresh user per test: the per-user limit never leaks between tests.
  mocks.userId = `walk-u-${++n}`;
  mocks.searchSedia.mockReset();
});

describe('GET /api/cagrilar — whole-list walk (NG-641)', () => {
  test('a walk with a failed page is partial: totalIsUpperBound true, served, and not remembered', async () => {
    mocks.searchSedia.mockResolvedValue(walk([topic('A'), topic('B')], 500, ['page 5: SEDIA 500']));
    const { status, body } = await call('status=OPEN&page=1&limit=20');
    expect(status).toBe(200);
    expect(body.partial).toBe(true);
    expect(body.totalIsUpperBound).toBe(true);
    expect(body.topics.map((t: { identifier: string }) => t.identifier)).toEqual(['A', 'B']);

    // Not remembered: the next request asks SEDIA again.
    await call('status=OPEN&page=1&limit=20');
    expect(mocks.searchSedia).toHaveBeenCalledTimes(2);
  });

  test('a walk that read fewer rows than SEDIA counted is partial even with no error', async () => {
    mocks.searchSedia.mockResolvedValue(walk([topic('A'), topic('B')], 60));
    const { body } = await call('status=OPEN&page=1&limit=20');
    expect(body.partial).toBe(true);
    expect(body.totalIsUpperBound).toBe(true);
  });

  test('a whole walk is exact, not partial, and a page change reuses it (one SEDIA call)', async () => {
    mocks.searchSedia.mockResolvedValue(walk([topic('A'), topic('B'), topic('C')], 3));
    const first = await call('status=OPEN&page=1&limit=2');
    expect(first.body.partial).toBe(false);
    expect(first.body.totalIsUpperBound).toBe(false);
    expect(first.body.totalResults).toBe(3);
    expect(first.body.topics.map((t: { identifier: string }) => t.identifier)).toEqual(['A', 'B']);

    const second = await call('status=OPEN&page=2&limit=2');
    expect(second.body.topics.map((t: { identifier: string }) => t.identifier)).toEqual(['C']);
    expect(mocks.searchSedia).toHaveBeenCalledTimes(1);
  });

  test('a row SEDIA lists twice is counted once in the total', async () => {
    mocks.searchSedia.mockResolvedValue(walk([topic('A'), topic('A'), topic('B')], 3));
    const { body } = await call('status=OPEN&page=1&limit=20');
    expect(body.totalResults).toBe(2);
    expect(body.topics.map((t: { identifier: string }) => t.identifier)).toEqual(['A', 'B']);
  });

  test('SEDIA lists one topic twice: 10 raw rows for 9 topics is whole, not partial, and remembered (NG-647 B-1)', async () => {
    // rowsRead counts the raw rows before duplicate copies are settled, so the duplicate is not a gap.
    const nine = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9'].map(topic);
    mocks.searchSedia.mockResolvedValue({
      totalResults: 10,
      pageNumber: 1,
      pageSize: 100,
      topics: nine,
      rowsRead: 10,
      schemaDrift: [],
      errors: [],
    });
    const first = await call('status=OPEN&page=1&limit=20');
    expect(first.status).toBe(200);
    expect(first.body.partial).toBe(false);
    expect(first.body.totalIsUpperBound).toBe(false);
    expect(first.body.totalResults).toBe(9);

    const second = await call('status=OPEN&page=1&limit=20');
    expect(second.body.partial).toBe(false);
    expect(mocks.searchSedia).toHaveBeenCalledTimes(1);
  });

  test('9 raw rows for SEDIA total 10 with 9 topics is partial and not remembered (NG-647 B-1 counter-case)', async () => {
    const nine = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9'].map(topic);
    mocks.searchSedia.mockResolvedValue({
      totalResults: 10,
      pageNumber: 1,
      pageSize: 100,
      topics: nine,
      rowsRead: 9,
      schemaDrift: [],
      errors: [],
    });
    const first = await call('status=OPEN&page=1&limit=20');
    expect(first.body.partial).toBe(true);
    expect(first.body.totalIsUpperBound).toBe(true);

    await call('status=OPEN&page=1&limit=20');
    expect(mocks.searchSedia).toHaveBeenCalledTimes(2);
  });

  test('all SEDIA pages failed and nothing came back: 503, not an empty list', async () => {
    mocks.searchSedia.mockResolvedValue(walk([], 0, ['page 1: SEDIA 500']));
    const { status, body } = await call('status=OPEN&page=1&limit=20');
    expect(status).toBe(503);
    expect(body.success).toBe(false);
  });

  test('a walk that stopped short with no error is partial and not remembered (NG-641 I2)', async () => {
    // The empty-page break in the adapter reports no error: 2 rows of SEDIA's 500 is the only sign.
    mocks.searchSedia.mockResolvedValue(walk([topic('A'), topic('B')], 500));
    const first = await call('status=OPEN&page=1&limit=20');
    expect(first.body.partial).toBe(true);
    await call('status=OPEN&page=1&limit=20');
    expect(mocks.searchSedia).toHaveBeenCalledTimes(2);
  });

  test('a walk whose envelope drifted is partial and not remembered (NG-641 I1)', async () => {
    // SEDIA dropped its total: the rows read are all there is, so the list cannot be called whole.
    mocks.searchSedia.mockResolvedValue({
      totalResults: 0,
      pageNumber: 1,
      pageSize: 100,
      topics: [topic('A'), topic('B'), topic('C')],
      rowsRead: 3,
      schemaDrift: ['search envelope changed on page 1: totalResults Invalid input'],
      errors: [],
    });
    const { body } = await call('status=OPEN&page=1&limit=20');
    expect(body.partial).toBe(true);
    await call('status=OPEN&page=1&limit=20');
    expect(mocks.searchSedia).toHaveBeenCalledTimes(2);
  });

  test('a whole walk is remembered: the second visit with another page asks SEDIA nothing', async () => {
    mocks.searchSedia.mockResolvedValue(walk([topic('A'), topic('B')], 2));
    await call('status=OPEN&page=1&limit=1');
    const again = await call('status=OPEN&page=2&limit=1');
    expect(again.body.partial).toBe(false);
    expect(again.body.topics.map((t: { identifier: string }) => t.identifier)).toEqual(['B']);
    expect(mocks.searchSedia).toHaveBeenCalledTimes(1);
  });

  test('the walk reads its pages a few at a time', async () => {
    mocks.searchSedia.mockResolvedValue(walk([topic('A')], 1));
    await call('status=OPEN&page=1&limit=20');
    expect(mocks.searchSedia.mock.calls[0]![0]).toMatchObject({ startPage: 1, concurrency: 4 });
  });
});
