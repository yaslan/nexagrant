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
  return { totalResults, pageNumber: 1, pageSize: 100, topics, schemaDrift: [], errors };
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

  test('all SEDIA pages failed and nothing came back: 503, not an empty list', async () => {
    mocks.searchSedia.mockResolvedValue(walk([], 0, ['page 1: SEDIA 500']));
    const { status, body } = await call('status=OPEN&page=1&limit=20');
    expect(status).toBe(503);
    expect(body.success).toBe(false);
  });
});
