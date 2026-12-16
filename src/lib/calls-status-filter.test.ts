import { describe, expect, it } from 'vitest';
import { SEDIA_RESULT_WINDOW, lastReachablePage } from './calls-paging';
import {
  SEDIA_STATUS_CODE,
  filterByEffectiveStatus,
  isEmptyPageWithMoreAhead,
  sediaStatusCodesFor,
  totalIsUpperBound,
} from './calls-status-filter';

const NOW = new Date('2026-11-30T12:00:00Z');
const PAST = '2026-11-01T12:00:00.000Z';
const FUTURE = '2026-12-15T12:00:00.000Z';

const row = (identifier: string, status: 'OPEN' | 'FORTHCOMING' | 'CLOSED', nextDeadlineAt: string | null) => ({
  identifier,
  status,
  nextDeadlineAt,
});

describe('sediaStatusCodesFor', () => {
  it('maps the requested statuses to SEDIA codes', () => {
    expect(sediaStatusCodesFor(['OPEN'])).toEqual([SEDIA_STATUS_CODE.OPEN]);
    expect(sediaStatusCodesFor(['FORTHCOMING', 'OPEN']).sort()).toEqual(
      [SEDIA_STATUS_CODE.FORTHCOMING, SEDIA_STATUS_CODE.OPEN].sort(),
    );
  });

  it('asks SEDIA for every status when CLOSED is requested, because a passed deadline makes an OPEN row CLOSED', () => {
    expect(sediaStatusCodesFor(['CLOSED']).sort()).toEqual(
      ['31094501', '31094502', '31094503'],
    );
    expect(sediaStatusCodesFor(['OPEN', 'CLOSED']).sort()).toEqual(
      ['31094501', '31094502', '31094503'],
    );
  });
});

describe('filterByEffectiveStatus', () => {
  const rows = [
    row('open-future', 'OPEN', FUTURE),
    row('open-past', 'OPEN', PAST),
    row('forthcoming-past', 'FORTHCOMING', PAST),
    row('forthcoming-no-deadline', 'FORTHCOMING', null),
    row('stored-closed-future', 'CLOSED', FUTURE),
    row('open-no-deadline', 'OPEN', null),
  ];
  const ids = (list: Array<{ identifier: string }>) => list.map((r) => r.identifier);

  it('OPEN keeps only rows whose deadline has not passed, and reads them OPEN', () => {
    const out = filterByEffectiveStatus(rows, ['OPEN'], NOW);
    expect(ids(out)).toEqual(['open-future', 'open-no-deadline']);
    expect(out.every((r) => r.status === 'OPEN')).toBe(true);
  });

  it('OPEN + FORTHCOMING drops the passed-deadline rows of both statuses', () => {
    expect(ids(filterByEffectiveStatus(rows, ['OPEN', 'FORTHCOMING'], NOW))).toEqual([
      'open-future',
      'forthcoming-no-deadline',
      'open-no-deadline',
    ]);
  });

  it('CLOSED keeps stored-CLOSED rows and passed-deadline rows that SEDIA still labels OPEN or FORTHCOMING', () => {
    const out = filterByEffectiveStatus(rows, ['CLOSED'], NOW);
    expect(ids(out)).toEqual(['open-past', 'forthcoming-past', 'stored-closed-future']);
    expect(out.every((r) => r.status === 'CLOSED')).toBe(true);
  });

  it('does not mutate the input rows', () => {
    const input = [row('open-past', 'OPEN', PAST)];
    filterByEffectiveStatus(input, ['CLOSED'], NOW);
    expect(input[0]?.status).toBe('OPEN');
  });

  it('returns nothing for an empty page', () => {
    expect(filterByEffectiveStatus([], ['OPEN'], NOW)).toEqual([]);
  });
});

describe('totalIsUpperBound', () => {
  it('is exact only when every status is requested (no row can be dropped)', () => {
    expect(totalIsUpperBound(['OPEN', 'FORTHCOMING', 'CLOSED'])).toBe(false);
    expect(totalIsUpperBound(['OPEN'])).toBe(true);
    expect(totalIsUpperBound(['OPEN', 'FORTHCOMING'])).toBe(true);
    expect(totalIsUpperBound(['CLOSED'])).toBe(true);
  });
});

describe('isEmptyPageWithMoreAhead', () => {
  it('is true when the deadline filter emptied a page of a ceiling count (rows further on)', () => {
    // Default filter (OPEN + FORTHCOMING): page 2 had 20 stored-OPEN rows, all past deadline.
    expect(
      isEmptyPageWithMoreAhead({ visibleRows: 0, totalResults: 500, totalIsUpperBound: true, hasNextPage: true }),
    ).toBe(true);
  });

  it('is false when the page still has visible rows', () => {
    expect(
      isEmptyPageWithMoreAhead({ visibleRows: 3, totalResults: 500, totalIsUpperBound: true, hasNextPage: true }),
    ).toBe(false);
  });

  it('is false for a real zero total (genuinely no results)', () => {
    expect(
      isEmptyPageWithMoreAhead({ visibleRows: 0, totalResults: 0, totalIsUpperBound: true, hasNextPage: false }),
    ).toBe(false);
  });

  it('is false when the count is exact (no row can have been dropped)', () => {
    expect(
      isEmptyPageWithMoreAhead({ visibleRows: 0, totalResults: 12, totalIsUpperBound: false, hasNextPage: true }),
    ).toBe(false);
  });

  it('is false on the last page: totalResults=25, page=2 of 20 per page (nothing further to point to)', () => {
    const totalPages = lastReachablePage(25, 20); // 2
    expect(totalPages).toBe(2);
    expect(
      isEmptyPageWithMoreAhead({
        visibleRows: 0,
        totalResults: 25,
        totalIsUpperBound: true,
        hasNextPage: 2 < totalPages,
      }),
    ).toBe(false);
  });

  it('is true on the page before the last, and false on the last page', () => {
    const totalPages = lastReachablePage(45, 20); // 3
    const at = (page: number) =>
      isEmptyPageWithMoreAhead({
        visibleRows: 0,
        totalResults: 45,
        totalIsUpperBound: true,
        hasNextPage: page < totalPages,
      });
    expect(at(2)).toBe(true);
    expect(at(3)).toBe(false);
  });

  it('at the SEDIA_RESULT_WINDOW boundary the last reachable page has no next page', () => {
    // 25 000 hits, 20 per page: SEDIA serves only 10 000 (500 pages), so the pager stops at 500.
    const totalPages = lastReachablePage(25_000, 20);
    expect(totalPages).toBe(SEDIA_RESULT_WINDOW / 20);
    const at = (page: number) =>
      isEmptyPageWithMoreAhead({
        visibleRows: 0,
        totalResults: 25_000,
        totalIsUpperBound: true,
        hasNextPage: page < totalPages,
      });
    expect(at(499)).toBe(true);
    expect(at(500)).toBe(false);
  });
});
