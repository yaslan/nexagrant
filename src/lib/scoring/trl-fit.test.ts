import { describe, expect, it } from 'vitest';
import { scoreWithTrlFit, TRL_FIT_VERSION } from '@/lib/scoring/trl-fit';

describe('scoreWithTrlFit (NG-46)', () => {
  it('gives the same call a different score at TRL 3 and at TRL 8 when the call expects TRL 7-9', () => {
    const call: [number, number] = [7, 9];
    const at3 = scoreWithTrlFit(80, 3, call);
    const at8 = scoreWithTrlFit(80, 8, call);

    expect(at3.score).not.toBe(at8.score);
    expect(at8.score).toBe(80); // inside the call's range: no penalty
    expect(at3.score).toBeLessThan(at8.score);
    expect(at3.trlFactor).not.toBeNull();
    expect(at3.version).toBe(TRL_FIT_VERSION);
  });

  it('applies no TRL term when the call TRL is unknown (absence is not zero)', () => {
    const r = scoreWithTrlFit(80, 3, null);
    expect(r.score).toBe(80);
    expect(r.trlFactor).toBeNull();
    expect(r.reason).toBe('call_trl_unknown');
  });

  it('applies no TRL term when the idea TRL is missing or out of range', () => {
    expect(scoreWithTrlFit(80, null, [7, 9])).toMatchObject({ score: 80, trlFactor: null, reason: 'idea_trl_missing' });
    expect(scoreWithTrlFit(80, 0, [7, 9])).toMatchObject({ score: 80, trlFactor: null, reason: 'idea_trl_missing' });
    expect(scoreWithTrlFit(80, 10, [7, 9])).toMatchObject({ score: 80, trlFactor: null, reason: 'idea_trl_missing' });
    expect(scoreWithTrlFit(80, 4.5, [7, 9])).toMatchObject({ score: 80, trlFactor: null, reason: 'idea_trl_missing' });
  });

  it('never raises a score and never goes below zero', () => {
    for (let t = 1; t <= 9; t++) {
      const r = scoreWithTrlFit(60, t, [9, 9]);
      expect(r.score).toBeGreaterThanOrEqual(0);
      expect(r.score).toBeLessThanOrEqual(60);
    }
    expect(scoreWithTrlFit(0, 1, [9, 9]).score).toBe(0);
  });

  it('is symmetric around the call range: one step below and one step above cost the same', () => {
    const call: [number, number] = [5, 6];
    expect(scoreWithTrlFit(100, 4, call).score).toBe(scoreWithTrlFit(100, 7, call).score);
  });

  it('is pure: the same input gives the same output', () => {
    expect(scoreWithTrlFit(72, 2, [6, 8])).toEqual(scoreWithTrlFit(72, 2, [6, 8]));
  });
});
