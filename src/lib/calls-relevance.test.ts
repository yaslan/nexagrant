import { describe, expect, it } from 'vitest';
import { RELEVANCE_TIER, relevanceTier, sortByRelevance } from '@/lib/calls-relevance';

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

  it('treats a missing title, description or call code as empty', () => {
    expect(relevanceTier({ identifier: TOPIC, callIdentifier: null, title: null }, 'heritage')).toBe(RELEVANCE_TIER.NONE);
    expect(relevanceTier({ identifier: TOPIC, callIdentifier: null, title: null }, TOPIC)).toBe(RELEVANCE_TIER.CODE_EXACT);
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
