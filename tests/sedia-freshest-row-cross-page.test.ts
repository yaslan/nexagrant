/**
 * NG-647 — one SEDIA identifier can come back on two different pages of the same walk. The copy
 * SEDIA ingested last (`esDA_IngestDate`) must win no matter which page holds it, and no matter in
 * which order the pages arrive (the calls route reads them in parallel, K1 reads them one by one).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SediaAdapter, pickFreshestRows } from '@/lib/adapters/sedia';

const ID = 'ERASMUS-EDU-2022-ECHE-CERT-FP';

const STALE_ROW = {
  reference: 'stale-2022',
  metadata: {
    identifier: [ID],
    title: ['STALE 2022 COPY'],
    status: ['31094502'],
    type: ['1'],
    deadlineDate: ['2027-01-26T00:00:00.000+0000'],
    esDA_IngestDate: ['2022-11-18T10:00:00.000+0100'],
  },
};

const FRESH_ROW = {
  reference: 'fresh-2026',
  metadata: {
    identifier: [ID],
    title: ['FRESH PORTAL COPY'],
    status: ['31094502'],
    type: ['1'],
    deadlineDate: ['2026-03-24T00:00:00.000+0000'],
    esDA_IngestDate: ['2026-10-06T11:37:47.169+0200'],
  },
};

const filler = (page: number) => ({
  reference: `filler-${page}`,
  metadata: { identifier: [`OTHER-${page}`], title: [`Other ${page}`], status: ['31094502'], type: ['1'] },
});

/** Two pages of two rows each; the duplicate sits on page `where.stale` and `where.fresh`. */
function pages(stalePage: number, freshPage: number) {
  const body = (n: number) => {
    const rows: unknown[] = [filler(n), filler(n + 10)];
    if (n === stalePage) rows.push(STALE_ROW);
    if (n === freshPage) rows.push(FRESH_ROW);
    return { totalResults: 4, results: rows };
  };
  return body;
}

/** Answers page n after `delayMs[n]` ms, so pages can arrive in any order. */
function sediaWithDelays(body: (n: number) => unknown, delayMs: Record<number, number>) {
  return vi.fn(async (url: string) => {
    const n = Number(new URL(url).searchParams.get('pageNumber'));
    await new Promise((resolve) => setTimeout(resolve, delayMs[n] ?? 0));
    return Response.json(body(n));
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SEDIA duplicate identifier across pages (NG-647)', () => {
  // `expected` is the page-order list of identifiers: the kept copy sits where its page puts it.
  const orders: Array<{
    name: string;
    stale: number;
    fresh: number;
    delay: Record<number, number>;
    expected: string[];
  }> = [
    {
      name: 'stale on page 1, fresh on page 2; page 1 arrives last',
      stale: 1,
      fresh: 2,
      delay: { 1: 40, 2: 0 },
      expected: ['OTHER-1', 'OTHER-11', 'OTHER-2', 'OTHER-12', ID],
    },
    {
      name: 'stale on page 1, fresh on page 2; page 2 arrives last',
      stale: 1,
      fresh: 2,
      delay: { 1: 0, 2: 40 },
      expected: ['OTHER-1', 'OTHER-11', 'OTHER-2', 'OTHER-12', ID],
    },
    {
      name: 'fresh on page 1, stale on page 2; page 2 arrives last',
      stale: 2,
      fresh: 1,
      delay: { 1: 0, 2: 40 },
      expected: ['OTHER-1', 'OTHER-11', ID, 'OTHER-2', 'OTHER-12'],
    },
    {
      name: 'fresh on page 1, stale on page 2; page 1 arrives last',
      stale: 2,
      fresh: 1,
      delay: { 1: 40, 2: 0 },
      expected: ['OTHER-1', 'OTHER-11', ID, 'OTHER-2', 'OTHER-12'],
    },
  ];

  for (const concurrency of [1, 4]) {
    for (const order of orders) {
      it(`concurrency ${concurrency}: ${order.name}`, async () => {
        vi.stubGlobal('fetch', sediaWithDelays(pages(order.stale, order.fresh), order.delay));
        const result = await new SediaAdapter().searchSedia({
          pageSize: 2,
          maxPages: 2,
          concurrency,
          attempts: 1,
          backoffMs: [0],
        });

        const copies = result.topics.filter((t) => t.identifier === ID);
        expect(copies).toHaveLength(1);
        expect(copies[0]?.title).toBe('FRESH PORTAL COPY');
        expect(result.topics.map((t) => t.identifier)).toEqual(order.expected);
      });
    }
  }
});

/** The real SEDIA answer for ERASMUS-EDU-2022-ECHE-CERT-FP (fetched 2026-12-28; see the fixture `_source`). */
describe('SEDIA real fixture: ERASMUS-EDU-2022-ECHE-CERT-FP holds two copies (NG-647)', () => {
  type Fixture = { rows: Array<{ reference: string; url: string; metadata: Record<string, unknown[]> }> };
  const fixture = JSON.parse(
    readFileSync(join(__dirname, 'fixtures', 'ng647-sedia-eche-rows.json'), 'utf8')
  ) as Fixture;

  it('the fixture holds two rows for the identifier', () => {
    expect(fixture.rows).toHaveLength(2);
    expect(fixture.rows.map((r) => r.metadata.identifier?.[0])).toEqual([ID, ID]);
  });

  it('keeps the row ingested 2026-10-06 (portal copy, last deadline 24 Mar 2026), not the 2022 copy', () => {
    const picked = pickFreshestRows(fixture.rows) as Fixture['rows'];
    expect(picked).toHaveLength(1);
    expect(picked[0]?.url).toContain('/portal/screen/opportunities/topic-details/');
    expect(picked[0]?.metadata.esDA_IngestDate?.[0]).toBe('2026-10-06T11:37:47.169+0200');
  });

  it('keeps the order of the other rows and leaves unique identifiers alone', () => {
    const other = { reference: 'x', url: 'u', metadata: { identifier: ['OTHER-1'] } };
    const out = pickFreshestRows([fixture.rows[1], other, fixture.rows[0]]) as Array<{
      metadata: Record<string, unknown[]>;
    }>;
    expect(out.map((r) => r.metadata.identifier?.[0])).toEqual(['OTHER-1', ID]);
    expect(out[1]?.metadata.esDA_IngestDate?.[0]).toBe('2026-10-06T11:37:47.169+0200');
  });

  it('a row with no ingest date loses to a dated row; a tie keeps the later row', () => {
    const dated = { metadata: { identifier: ['A'], esDA_IngestDate: ['2026-01-01T00:00:00.000+0000'] }, n: 1 };
    const undated = { metadata: { identifier: ['A'] }, n: 2 };
    const tieLater = { metadata: { identifier: ['A'], esDA_IngestDate: ['2026-01-01T00:00:00.000+0000'] }, n: 3 };
    expect(pickFreshestRows([undated, dated]).map((r) => (r as { n: number }).n)).toEqual([1]);
    expect(pickFreshestRows([dated, tieLater]).map((r) => (r as { n: number }).n)).toEqual([3]);
  });
});
