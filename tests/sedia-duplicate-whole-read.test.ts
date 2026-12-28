/**
 * NG-647 bulgu B-1 / B-2 / B-3. Two rules are pinned here:
 *
 * - B-1: a read is whole when it holds every raw row SEDIA counted, checked BEFORE a duplicate
 *   identifier is settled. One topic listed twice must not make a full read look partial.
 * - B-2: the freshest copy is chosen among rows that pass the schema. A newest copy that fails the
 *   schema must not hide an older valid copy; the schema failure is still recorded as drift.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SediaAdapter, pickFreshestRows } from '@/lib/adapters/sedia';
import { sediaReadIsWhole } from '@/lib/calls-full-list';

const ID = 'ERASMUS-EDU-2022-ECHE-CERT-FP';

function row(identifier: string, title: string, ingest?: string) {
  return {
    reference: `${identifier}-${title}`,
    metadata: {
      identifier: [identifier],
      title: [title],
      status: ['31094502'],
      type: ['1'],
      ...(ingest ? { esDA_IngestDate: [ingest] } : {}),
    },
  };
}

/** A row with no title: fails SediaRawMetadataSchema (title is required). */
function brokenRow(identifier: string, ingest?: string) {
  return {
    reference: `${identifier}-broken`,
    metadata: {
      identifier: [identifier],
      status: ['31094502'],
      type: ['1'],
      ...(ingest ? { esDA_IngestDate: [ingest] } : {}),
    },
  };
}

const STALE = row(ID, 'STALE 2022 COPY', '2022-11-18T10:00:00.000+0100');
const FRESH = row(ID, 'FRESH PORTAL COPY', '2026-10-06T11:37:47.169+0200');
const FRESH_BROKEN = brokenRow(ID, '2026-10-06T11:37:47.169+0200');

function uniqueRows(prefix: string, count: number) {
  return Array.from({ length: count }, (_, i) => row(`${prefix}-${i}`, `${prefix} ${i}`));
}

/** Serves `pages[n]` (by pageNumber) with SEDIA's total. A page with no entry answers with an empty list. */
function serve(pages: Record<number, unknown[]>, total: number) {
  return vi.fn(async (url: string) => {
    const n = Number(new URL(url).searchParams.get('pageNumber'));
    return Response.json({ totalResults: total, results: pages[n] ?? [] });
  });
}

/** Answers page n after `delayMs[n]` ms, so pages can arrive in any order. */
function serveWithDelays(pages: Record<number, unknown[]>, total: number, delayMs: Record<number, number>) {
  return vi.fn(async (url: string) => {
    const n = Number(new URL(url).searchParams.get('pageNumber'));
    await new Promise((resolve) => setTimeout(resolve, delayMs[n] ?? 0));
    return Response.json({ totalResults: total, results: pages[n] ?? [] });
  });
}

const baseOptions = { pageSize: 5, maxPages: 2, attempts: 1, backoffMs: [0] };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('B-1: a whole read is counted in raw rows, before duplicates are settled (NG-647)', () => {
  it('10 raw rows with one identifier twice: 9 topics, whole, and the read counts 10 rows', async () => {
    vi.stubGlobal(
      'fetch',
      serve({ 1: [...uniqueRows('A', 4), STALE], 2: [...uniqueRows('B', 4), FRESH] }, 10)
    );
    const result = await new SediaAdapter().searchSedia({ ...baseOptions, concurrency: 1 });

    expect(result.topics).toHaveLength(9);
    expect(result.topics.find((t) => t.identifier === ID)?.title).toBe('FRESH PORTAL COPY');
    expect(result.rowsRead).toBe(10);
    expect(result.duplicatesDropped).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.schemaDrift).toEqual([]);
    expect(sediaReadIsWhole(result, 10)).toBe(true);
  });

  it('the same duplicate read in parallel (concurrency 4) is whole too', async () => {
    vi.stubGlobal(
      'fetch',
      serveWithDelays({ 1: [...uniqueRows('A', 4), STALE], 2: [...uniqueRows('B', 4), FRESH] }, 10, { 1: 30 })
    );
    const result = await new SediaAdapter().searchSedia({ ...baseOptions, concurrency: 4 });

    expect(result.topics).toHaveLength(9);
    expect(sediaReadIsWhole(result, 10)).toBe(true);
  });

  it('10 rows, one identifier twice, but page 2 is missing (SEDIA stops early): partial, not whole', async () => {
    vi.stubGlobal('fetch', serve({ 1: [...uniqueRows('A', 4), STALE] }, 10));
    const result = await new SediaAdapter().searchSedia({ ...baseOptions, concurrency: 1 });

    expect(result.rowsRead).toBe(5);
    expect(sediaReadIsWhole(result, 10)).toBe(false);
  });

  it('10 rows, one identifier twice, but page 2 fails: partial, not whole', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const n = Number(new URL(url).searchParams.get('pageNumber'));
        if (n === 2) return new Response('upstream down', { status: 500 });
        return Response.json({ totalResults: 10, results: [...uniqueRows('A', 4), STALE] });
      })
    );
    const result = await new SediaAdapter().searchSedia({ ...baseOptions, concurrency: 1 });

    expect(result.errors.length).toBeGreaterThan(0);
    expect(sediaReadIsWhole(result, 10)).toBe(false);
  });

  it('a read that starts at page 2 counts its own raw rows against the total', async () => {
    vi.stubGlobal(
      'fetch',
      serve({ 2: [...uniqueRows('A', 4), STALE], 3: [...uniqueRows('B', 4), FRESH] }, 10)
    );
    const result = await new SediaAdapter().searchSedia({ ...baseOptions, startPage: 2, concurrency: 1 });

    expect(result.pageNumber).toBe(2);
    expect(result.topics).toHaveLength(9);
    expect(result.topics.find((t) => t.identifier === ID)?.title).toBe('FRESH PORTAL COPY');
    expect(result.rowsRead).toBe(10);
    expect(sediaReadIsWhole(result, 10)).toBe(true);
  });
});

describe('B-1: sediaReadIsWhole compares raw rows read with the rows expected (NG-647)', () => {
  it('10 raw rows read is whole even when one copy was dropped; 9 raw rows is not', () => {
    expect(sediaReadIsWhole({ errors: [], schemaDrift: [], rowsRead: 10 }, 10)).toBe(true);
    expect(sediaReadIsWhole({ errors: [], schemaDrift: [], rowsRead: 9 }, 10)).toBe(false);
  });

  it('an error or drift still makes a read partial, whatever the row count', () => {
    expect(sediaReadIsWhole({ errors: ['x'], schemaDrift: [], rowsRead: 10 }, 10)).toBe(false);
    expect(sediaReadIsWhole({ errors: [], schemaDrift: ['y'], rowsRead: 10 }, 10)).toBe(false);
  });
});

describe('B-2: the freshest copy is chosen among rows that pass the schema (NG-647)', () => {
  for (const concurrency of [1, 4]) {
    it(`concurrency ${concurrency}: a broken newest copy on page 2 keeps the valid older copy on page 1`, async () => {
      vi.stubGlobal(
        'fetch',
        serveWithDelays({ 1: [...uniqueRows('A', 4), STALE], 2: [...uniqueRows('B', 4), FRESH_BROKEN] }, 10, {
          1: 30,
        })
      );
      const result = await new SediaAdapter().searchSedia({ ...baseOptions, concurrency });

      const copies = result.topics.filter((t) => t.identifier === ID);
      expect(copies).toHaveLength(1);
      expect(copies[0]?.title).toBe('STALE 2022 COPY');
      // The broken copy is still recorded as shape drift, so the read is not whole.
      expect(result.schemaDrift.some((d) => d.startsWith('result missing required metadata'))).toBe(true);
      expect(sediaReadIsWhole(result, 10)).toBe(false);
    });

    it(`concurrency ${concurrency}: a broken newest copy on page 1 keeps the valid older copy on page 2`, async () => {
      vi.stubGlobal(
        'fetch',
        serve({ 1: [...uniqueRows('A', 4), FRESH_BROKEN], 2: [...uniqueRows('B', 4), STALE] }, 10)
      );
      const result = await new SediaAdapter().searchSedia({ ...baseOptions, concurrency });

      const copies = result.topics.filter((t) => t.identifier === ID);
      expect(copies).toHaveLength(1);
      expect(copies[0]?.title).toBe('STALE 2022 COPY');
      expect(result.schemaDrift.length).toBeGreaterThan(0);
    });
  }
});

describe('bad and tied ingest dates across pages (NG-647)', () => {
  const UNPARSABLE = row(ID, 'UNPARSABLE DATE COPY', 'not-a-date');
  const TIE_A = row(ID, 'TIE ON PAGE 1', '2026-01-01T00:00:00.000+0000');
  const TIE_B = row(ID, 'TIE ON PAGE 2', '2026-01-01T00:00:00.000+0000');

  for (const concurrency of [1, 4]) {
    it(`concurrency ${concurrency}: an unparsable date loses to a dated copy on the other page`, async () => {
      vi.stubGlobal(
        'fetch',
        serve({ 1: [...uniqueRows('A', 4), UNPARSABLE], 2: [...uniqueRows('B', 4), STALE] }, 10)
      );
      const result = await new SediaAdapter().searchSedia({ ...baseOptions, concurrency });
      expect(result.topics.find((t) => t.identifier === ID)?.title).toBe('STALE 2022 COPY');
      expect(sediaReadIsWhole(result, 10)).toBe(true);
    });

    it(`concurrency ${concurrency}: two copies with the same ingest time keep the later page`, async () => {
      vi.stubGlobal(
        'fetch',
        serve({ 1: [...uniqueRows('A', 4), TIE_A], 2: [...uniqueRows('B', 4), TIE_B] }, 10)
      );
      const result = await new SediaAdapter().searchSedia({ ...baseOptions, concurrency });
      expect(result.topics.find((t) => t.identifier === ID)?.title).toBe('TIE ON PAGE 2');
    });
  }

  it('pickFreshestRows: a tie keeps the later row, an unparsable date loses to a dated one', () => {
    const dated = row('Z', 'dated', '2026-01-01T00:00:00.000+0000');
    const bad = row('Z', 'bad', 'not-a-date');
    expect(pickFreshestRows([bad, dated]).map((r) => (r as { metadata: { title: string[] } }).metadata.title[0])).toEqual([
      'dated',
    ]);
    expect(pickFreshestRows([dated, bad]).map((r) => (r as { metadata: { title: string[] } }).metadata.title[0])).toEqual([
      'dated',
    ]);
  });
});
