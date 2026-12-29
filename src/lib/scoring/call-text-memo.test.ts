import { describe, expect, it } from 'vitest';
import { callTextPartsOf, foldTerm, type RuleCall } from '@/lib/scoring/call-rule-score';

const call = (over: Partial<RuleCall> = {}): RuleCall => ({
  identifier: 'MEMO-1',
  title: 'Genel çağrı',
  callTitle: 'Kültür',
  keywords: ['kırsal turizm'],
  description: 'Yerel projeler',
  eligibleCountries: null,
  eligibleApplicantTypes: [],
  trl: null,
  ...over,
});

describe('callTextPartsOf (NG-664 memo)', () => {
  it('the same call gives the same parts object again', () => {
    const a = callTextPartsOf(call());
    const b = callTextPartsOf(call());

    expect(b).toBe(a);
  });

  it('a changed keyword list with the same identifier is folded again, not answered from the old entry', () => {
    const before = callTextPartsOf(call({ keywords: ['kırsal turizm'] }));
    const after = callTextPartsOf(call({ keywords: ['enerji verimliliği'] }));

    expect(after).not.toBe(before);
    expect(after.body).toContain('enerji verimliligi');
    expect(after.body).not.toContain('kirsal turizm');
  });

  it('a changed title, call title or description is folded again', () => {
    const base = callTextPartsOf(call());

    expect(callTextPartsOf(call({ title: 'Yeni başlık' }))).not.toBe(base);
    expect(callTextPartsOf(call({ callTitle: 'Başka' }))).not.toBe(base);
    expect(callTextPartsOf(call({ description: 'Tamamen farklı' })).full).toContain('tamamen farkli');
  });

  it('a keyword that is not a string is still folded (no memo entry is kept for it)', () => {
    const weird = call({ keywords: ['turizm', 42 as unknown as string] });

    const parts = callTextPartsOf(weird);

    expect(parts.full).toContain('turizm');
    expect(callTextPartsOf(weird)).not.toBe(parts);
  });

  it('foldTerm gives the same text whether the string is memoised or not', () => {
    const short = 'Kırsal Turizm, Ağ';
    const long = `${short} ${'x'.repeat(300)}`;

    expect(foldTerm(short)).toBe('kirsal turizm, ag');
    expect(foldTerm(short)).toBe(foldTerm(short));
    expect(foldTerm(long)).toBe(foldTerm(long));
    expect(foldTerm(long).startsWith('kirsal turizm, ag x')).toBe(true);
  });
});
