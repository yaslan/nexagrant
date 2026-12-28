/**
 * NG-641 (review, extra) — the CLOSED list is one SEDIA page. A page with one malformed row must count
 * as partial, so the cache gate (`searchSediaAndRemember` → `sediaReadIsWhole`) does not remember it.
 * The gate is the same function the route uses, so these tests pin the rule it applies.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { SediaAdapter } from '@/lib/adapters/sedia';
import { expectedPageRows, sediaReadIsWhole } from '@/lib/calls-full-list';

const PAGE = 100;

function row(k: number) {
  return { metadata: { identifier: [`HORIZON-C-${k}`], title: [`Topic ${k}`], status: ['31094502'] } };
}

function stubPage(results: unknown[], totalResults: number) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ totalResults, results }))
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CLOSED single page: one malformed row makes the page partial (NG-641)', () => {
  test('a clean page of three rows is whole and may be remembered', async () => {
    stubPage([row(1), row(2), row(3)], 3);
    const result = await new SediaAdapter().searchSedia({
      pageSize: PAGE,
      startPage: 1,
      maxPages: 1,
      attempts: 1,
      backoffMs: [0],
    });
    expect(result.topics).toHaveLength(3);
    expect(result.schemaDrift).toEqual([]);
    expect(sediaReadIsWhole(result, expectedPageRows(result.totalResults, 1, PAGE))).toBe(true);
  });

  test('a page with one row missing its identifier is partial: drift is recorded and the gate refuses it', async () => {
    stubPage([row(1), { metadata: { title: ['no identifier'] } }, row(3)], 3);
    const result = await new SediaAdapter().searchSedia({
      pageSize: PAGE,
      startPage: 1,
      maxPages: 1,
      attempts: 1,
      backoffMs: [0],
    });
    expect(result.topics).toHaveLength(2);
    expect(result.schemaDrift.length).toBeGreaterThan(0);
    expect(sediaReadIsWhole(result, expectedPageRows(result.totalResults, 1, PAGE))).toBe(false);
  });
});
