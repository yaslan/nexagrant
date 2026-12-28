import { describe, expect, it } from 'vitest';
import { foldedGlossary } from '@/lib/scoring/call-rule-score';
import { TR_EN_TERMS } from '@/lib/scoring/tr-en-terms';

/**
 * NG-648 N-3: the folded glossary is memoised by the identity of the glossary object. These tests pin the
 * three things the memo must keep: the same object is folded once, a different object is never served
 * another object's fold, and the memoised fold has the same content as a fresh one.
 */
describe('foldedGlossary memo (NG-648 N-3)', () => {
  it('the same glossary object gives the same Map reference', () => {
    const glossary = { 'Yapay Zeka': ['Artificial Intelligence'] };
    expect(foldedGlossary(glossary)).toBe(foldedGlossary(glossary));
  });

  it('a different glossary object with different content gets its own fold', () => {
    const a = { 'yapay zeka': ['artificial intelligence'] };
    const b = { 'yapay zeka': ['robotics'] };
    const folded_a = foldedGlossary(a);
    const folded_b = foldedGlossary(b);
    expect(folded_b).not.toBe(folded_a);
    expect(folded_a.get('yapay zeka')).toEqual(['artificial intelligence']);
    expect(folded_b.get('yapay zeka')).toEqual(['robotics']);
  });

  it('memoised and freshly folded glossaries have the same content', () => {
    const memoised = foldedGlossary(TR_EN_TERMS);
    // A copy is a new object, so it is folded from scratch: the unmemoised path.
    const fresh = foldedGlossary({ ...TR_EN_TERMS });
    expect(fresh).not.toBe(memoised);
    expect([...fresh.entries()]).toEqual([...memoised.entries()]);
  });
});
