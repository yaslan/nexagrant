/**
 * NG-641 — the whole calls list: one row per identifier (last record wins), filtered by the
 * effective status, then cut into pages.
 */
import { describe, expect, test } from 'vitest';
import { buildFullCallList, dedupeByIdentifier, pageSlice } from '@/lib/calls-full-list';

const NOW = new Date('2026-12-28T10:00:00.000Z');
const PAST = '2026-01-27T16:00:00.000Z';
const FUTURE = '2027-09-22T16:00:00.000Z';

const row = (identifier: string, status: 'OPEN' | 'FORTHCOMING' | 'CLOSED', nextDeadlineAt: string | null, title = identifier) => ({
  identifier,
  title,
  status,
  nextDeadlineAt,
});

describe('dedupeByIdentifier', () => {
  test('keeps one row per identifier and the last record wins, in first-seen order', () => {
    const out = dedupeByIdentifier([
      row('A', 'OPEN', FUTURE, 'first'),
      row('B', 'OPEN', FUTURE),
      row('A', 'OPEN', FUTURE, 'last'),
    ]);
    expect(out.map((r) => r.identifier)).toEqual(['A', 'B']);
    expect(out[0]!.title).toBe('last');
  });
});

describe('buildFullCallList', () => {
  test('a passed deadline reads CLOSED: an OPEN-only request drops it, a CLOSED request keeps it', () => {
    const rows = [row('open-future', 'OPEN', FUTURE), row('open-past', 'OPEN', PAST)];
    expect(buildFullCallList(rows, ['OPEN'], NOW).map((r) => r.identifier)).toEqual(['open-future']);
    const closed = buildFullCallList(rows, ['CLOSED'], NOW);
    expect(closed.map((r) => r.identifier)).toEqual(['open-past']);
    expect(closed[0]!.status).toBe('CLOSED');
  });

  test('duplicates are counted once, before the filter', () => {
    const rows = [row('A', 'OPEN', FUTURE), row('A', 'OPEN', FUTURE), row('B', 'OPEN', FUTURE)];
    expect(buildFullCallList(rows, ['OPEN'], NOW)).toHaveLength(2);
  });

  test('a row without a deadline stays as SEDIA says it is', () => {
    const out = buildFullCallList([row('no-date', 'OPEN', null)], ['OPEN'], NOW);
    expect(out.map((r) => r.identifier)).toEqual(['no-date']);
  });

  test('the whole list is the same whatever the page asked: it is built once, then cut', () => {
    const rows = Array.from({ length: 45 }, (_, i) => row(`T-${i + 1}`, 'OPEN', FUTURE));
    const list = buildFullCallList(rows, ['OPEN'], NOW);
    expect(list).toHaveLength(45);
    expect(pageSlice(list, 1, 20)).toHaveLength(20);
    expect(pageSlice(list, 3, 20)).toHaveLength(5);
    expect(pageSlice(list, 4, 20)).toEqual([]);
  });
});

describe('pageSlice', () => {
  test('page n holds rows (n-1)*size .. n*size-1; past the end is empty', () => {
    const list = ['a', 'b', 'c', 'd', 'e'];
    expect(pageSlice(list, 1, 2)).toEqual(['a', 'b']);
    expect(pageSlice(list, 2, 2)).toEqual(['c', 'd']);
    expect(pageSlice(list, 3, 2)).toEqual(['e']);
    expect(pageSlice(list, 4, 2)).toEqual([]);
  });
});
