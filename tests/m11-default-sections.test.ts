import { describe, expect, test } from 'vitest';
import { freshDefaultPartBSections } from '../src/modules/m11/types';

/**
 * NG-715: the Part B default frame is handed out as a fresh deep copy on every call. A write to
 * one copy (a lock, a save, a comment) must never show up in the next copy.
 */
describe('freshDefaultPartBSections (NG-715)', () => {
  test('returns the eight-section frame with no prose and no authorship', () => {
    const sections = freshDefaultPartBSections();
    expect(sections).toHaveLength(8);
    for (const s of sections) expect(s.content).toBe('');
  });

  test('each call returns new section objects, not shared ones', () => {
    const a = freshDefaultPartBSections();
    const b = freshDefaultPartBSections();
    expect(a).not.toBe(b);
    expect(a[0]).not.toBe(b[0]);
  });

  test('a write to one copy does not reach the next copy', () => {
    const first = freshDefaultPartBSections();
    first[0]!.content = 'written by tenant A';
    first[0]!.lockedBy = 'usr-a';
    const second = freshDefaultPartBSections();
    expect(second[0]!.content).toBe('');
    expect(second[0]!.lockedBy).toBeUndefined();
  });
});
