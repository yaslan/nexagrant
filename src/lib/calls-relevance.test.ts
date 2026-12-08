import { describe, expect, it } from 'vitest';
import { RELEVANCE_TIER, pinExactFirst, relevanceTier, sortByRelevance } from '@/lib/calls-relevance';

const CALL = 'HORIZON-CL5-2027-HERITAGE-03';
const TOPIC = `${CALL}-01`;

describe('relevanceTier', () => {
  it('ranks an exact topic or call code highest', () => {
    expect(relevanceTier({ identifier: TOPIC, callIdentifier: CALL, title: 'x' }, TOPIC)).toBe(RELEVANCE_TIER.CODE_EXACT);
    expect(relevanceTier({ identifier: TOPIC, callIdentifier: CALL, title: 'x' }, CALL)).toBe(RELEVANCE_TIER.CODE_EXACT);
  });

  it('matches codes case-insensitively and ignores surrounding spaces', () => {
    expect(relevanceTier({ identifier: TOPIC }, `  ${CALL.toLowerCase()}  `)).toBe(RELEVANCE_TIER.CODE_PREFIX);
    expect(relevanceTier({ identifier: TOPIC, callIdentifier: CALL }, CALL.toLowerCase())).toBe(RELEVANCE_TIER.CODE_EXACT);
  });

  it('matches a code prefix, not a code in the middle', () => {
    expect(relevanceTier({ identifier: TOPIC }, 'HORIZON-CL5-2027')).toBe(RELEVANCE_TIER.CODE_PREFIX);
    expect(relevanceTier({ identifier: TOPIC }, 'CL5-2027')).toBe(RELEVANCE_TIER.NONE);
  });

  it('ranks a title match below a code match and above a description match', () => {
    const fields = { identifier: 'OTHER-1', title: 'Kültürel miras dijitalleşmesi', description: 'miras' };
    expect(relevanceTier(fields, 'miras')).toBe(RELEVANCE_TIER.TITLE);
    expect(relevanceTier({ identifier: 'OTHER-1', description: 'miras' }, 'miras')).toBe(RELEVANCE_TIER.TEXT);
    expect(RELEVANCE_TIER.CODE_PREFIX).toBeGreaterThan(RELEVANCE_TIER.TITLE);
    expect(RELEVANCE_TIER.TITLE).toBeGreaterThan(RELEVANCE_TIER.TEXT);
  });

  it('is 0 for an empty search text and for no match', () => {
    expect(relevanceTier({ identifier: TOPIC, title: 'abc' }, '')).toBe(RELEVANCE_TIER.NONE);
    expect(relevanceTier({ identifier: TOPIC, title: 'abc' }, '   ')).toBe(RELEVANCE_TIER.NONE);
    expect(relevanceTier({ identifier: TOPIC, title: 'abc', description: null }, 'zzz')).toBe(RELEVANCE_TIER.NONE);
  });

  it('finds a Turkish capital İ title with a lower-case query (NG-462 K-1)', () => {
    expect(relevanceTier({ identifier: 'X-1', title: 'İklim ve enerji' }, 'iklim')).toBe(RELEVANCE_TIER.TITLE);
    expect(relevanceTier({ identifier: 'X-1', title: 'İklim ve enerji' }, 'İklim')).toBe(RELEVANCE_TIER.TITLE);
  });

  it('matches İSTANBUL and istanbul in both directions', () => {
    expect(relevanceTier({ identifier: 'X-1', title: 'İSTANBUL' }, 'istanbul')).toBe(RELEVANCE_TIER.TITLE);
    expect(relevanceTier({ identifier: 'X-1', title: 'istanbul' }, 'İSTANBUL')).toBe(RELEVANCE_TIER.TITLE);
    expect(relevanceTier({ identifier: 'X-1', description: 'İstanbul' }, 'istanbul')).toBe(RELEVANCE_TIER.TEXT);
  });

  it('matches the Turkish capital I with the dotless ı (NG-487): "ışık" and "IŞIK" meet', () => {
    expect(relevanceTier({ identifier: 'X-1', title: 'Işık kaynakları' }, 'IŞIK')).toBe(RELEVANCE_TIER.TITLE);
    expect(relevanceTier({ identifier: 'X-1', title: 'IŞIK kaynakları' }, 'ışık')).toBe(RELEVANCE_TIER.TITLE);
    expect(relevanceTier({ identifier: 'X-1', title: 'ışık' }, 'IŞIK')).toBe(RELEVANCE_TIER.TITLE);
    expect(relevanceTier({ identifier: 'X-1', description: 'ışık' }, 'Işık')).toBe(RELEVANCE_TIER.TEXT);
  });

  it('folds dotless ı to i for search, both ways (NG-487 documented cost)', () => {
    expect(relevanceTier({ identifier: 'X-1', title: 'ısı' }, 'isi')).toBe(RELEVANCE_TIER.TITLE);
    expect(relevanceTier({ identifier: 'X-1', title: 'isi' }, 'ısı')).toBe(RELEVANCE_TIER.TITLE);
  });

  it('keeps Latin codes intact when the query is upper-case (no ı mangling of HORIZON)', () => {
    expect(relevanceTier({ identifier: 'HORIZON-CL6-2027-01' }, 'horizon-cl6')).toBe(RELEVANCE_TIER.CODE_PREFIX);
    expect(relevanceTier({ identifier: 'HORIZON-CL6-2027-01' }, 'HORIZON-CL6')).toBe(RELEVANCE_TIER.CODE_PREFIX);
  });

  it('still matches a capital İ with a lower-case i after the I mapping (NG-462 K-1 kept)', () => {
    expect(relevanceTier({ identifier: 'X-1', title: 'İklim' }, 'iklim')).toBe(RELEVANCE_TIER.TITLE);
    expect(relevanceTier({ identifier: 'X-1', title: 'İklim' }, 'İKLİM')).toBe(RELEVANCE_TIER.TITLE);
  });

  it('treats a missing title, description or call code as empty', () => {
    expect(relevanceTier({ identifier: TOPIC, callIdentifier: null, title: null }, 'heritage')).toBe(RELEVANCE_TIER.NONE);
    expect(relevanceTier({ identifier: TOPIC, callIdentifier: null, title: null }, TOPIC)).toBe(RELEVANCE_TIER.CODE_EXACT);
  });
});

describe('pinExactFirst', () => {
  type Row = { identifier: string; id: string };
  const r = (id: string): Row => ({ identifier: `X-${id}`, id });
  const ids = (rows: Row[]) => rows.map((x) => x.id);

  it('moves an exact call found later in the page to the top, once', () => {
    const page = [r('1'), r('2'), r('3')];
    expect(ids(pinExactFirst(page, r('3'), 20))).toEqual(['3', '1', '2']);
  });

  it('adds an exact call that is not on the page to the top, and keeps the page under its cap', () => {
    const page = [r('1'), r('2')];
    expect(ids(pinExactFirst(page, r('9'), 20))).toEqual(['9', '1', '2']);
    const full = [r('1'), r('2'), r('3')];
    expect(ids(pinExactFirst(full, r('9'), 3))).toEqual(['9', '1', '2']);
  });

  it('returns the page as it was when there is no exact call', () => {
    const page = [r('1'), r('2')];
    expect(ids(pinExactFirst(page, null, 20))).toEqual(['1', '2']);
  });

  it('does not change the input array', () => {
    const page = [r('1'), r('2')];
    pinExactFirst(page, r('2'), 20);
    expect(ids(page)).toEqual(['1', '2']);
  });
});

describe('sortByRelevance', () => {
  type Row = { id: string; identifier: string; title: string; description?: string };
  const row = (id: string, identifier: string, title: string, description?: string): Row => ({ id, identifier, title, description });
  const fieldsOf = (r: Row) => r;

  it('puts an exact code first, then a code prefix, then a title, then a text match', () => {
    const rows = [
      row('text', 'X-9', 'Başka', 'HORIZON-CL5-2027-HERITAGE-03 geçiyor'),
      row('title', 'X-8', 'HORIZON-CL5-2027-HERITAGE-03 başlığı'),
      row('prefix', 'HORIZON-CL5-2027-HERITAGE-03-02', 'Başka'),
      row('exact', CALL, 'Başka'),
    ];
    const out = sortByRelevance(rows, CALL, fieldsOf).map((r) => r.id);
    expect(out).toEqual(['exact', 'prefix', 'title', 'text']);
  });

  it('keeps the input order within one tier (stable)', () => {
    const rows = [row('a', 'X-1', 'miras'), row('b', 'X-2', 'miras'), row('c', 'X-3', 'miras')];
    expect(sortByRelevance(rows, 'miras', fieldsOf).map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });

  it('leaves the list as it was for an empty search text', () => {
    const rows = [row('b', 'X-2', 'b'), row('a', 'X-1', 'a')];
    expect(sortByRelevance(rows, '', fieldsOf).map((r) => r.id)).toEqual(['b', 'a']);
  });

  it('does not change the input array', () => {
    const rows = [row('text', 'X-9', 'x', 'miras'), row('title', 'X-8', 'miras')];
    const before = rows.map((r) => r.id);
    sortByRelevance(rows, 'miras', fieldsOf);
    expect(rows.map((r) => r.id)).toEqual(before);
  });
});
