/**
 * NG-641 I1/I2 — the one rule for whether a SEDIA read is whole (the route's `partial` flag and whether
 * the read may be remembered), and the row count one page should hold.
 */
import { describe, expect, test } from 'vitest';
import { expectedPageRows, sediaReadIsWhole } from '@/lib/calls-full-list';

const ok = { errors: [], schemaDrift: [] } as const;

// `rowsRead` is the raw row count read before duplicates are settled (NG-647 B-1).
describe('sediaReadIsWhole (NG-641 I1, I2)', () => {
  test('every row read and no error or drift: whole', () => {
    expect(sediaReadIsWhole({ ...ok, rowsRead: 3 }, 3)).toBe(true);
  });

  test('fewer rows than SEDIA counted (an empty page cut the walk): not whole, even with no error', () => {
    expect(sediaReadIsWhole({ ...ok, rowsRead: 2 }, 500)).toBe(false);
  });

  test('a failed page is not whole, even when every row of the pages read came back', () => {
    expect(sediaReadIsWhole({ errors: ['Page 5 fetch error: 500'], schemaDrift: [], rowsRead: 3 }, 3)).toBe(false);
  });

  test('schema drift is not whole: a missing total or a dropped row is a contract change, not a complete list', () => {
    expect(sediaReadIsWhole({ errors: [], schemaDrift: ['search envelope changed'], rowsRead: 1 }, 1)).toBe(false);
  });

  test('an empty read that SEDIA counted as empty is whole', () => {
    expect(sediaReadIsWhole({ ...ok, rowsRead: 0 }, 0)).toBe(true);
  });
});

describe('expectedPageRows', () => {
  test('a full page holds pageSize rows', () => {
    expect(expectedPageRows(1065, 1, 100)).toBe(100);
  });

  test('the last page holds what is left', () => {
    expect(expectedPageRows(1065, 11, 100)).toBe(65);
  });

  test('a page past the total holds none', () => {
    expect(expectedPageRows(1065, 12, 100)).toBe(0);
    expect(expectedPageRows(0, 1, 20)).toBe(0);
  });
});
