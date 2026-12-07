import { describe, expect, test } from 'vitest';

import { parseCallTrlRange } from '@/lib/call-trl-text';

/** NG-485 — the TRL range read from a call text (display only; Topic.trl still wins). */
describe('parseCallTrlRange', () => {
  test.each([
    ['the call expects TRL 6-8 at the end', { min: 6, max: 8 }],
    ['expected TRL 6 to 8', { min: 6, max: 8 }],
    ['Projeler TRL 5 seviyesine ulaşmalı', { min: 5, max: 5 }],
    ['TRL6–7 demonstration', { min: 6, max: 7 }],
    ['TRL 6 — 8', { min: 6, max: 8 }],
    ['Technology Readiness Level 4-6 is expected', { min: 4, max: 6 }],
    ['Technology Readiness Level (TRL) 3 to 5', { min: 3, max: 5 }],
    ['TRL: 2-3', { min: 2, max: 3 }],
    ['TRL 1-9', { min: 1, max: 9 }],
  ])('%s → %j', (text, expected) => {
    expect(parseCallTrlRange(text)).toEqual(expected);
  });

  test('the first valid range wins when a text names several', () => {
    expect(parseCallTrlRange('starts at TRL 2-3; ends at TRL 6-8')).toEqual({ min: 2, max: 3 });
  });

  test('a TRL word with no number is not a range', () => {
    expect(parseCallTrlRange('TRL ile ilgili başvurular')).toBeNull();
    expect(parseCallTrlRange('Technology Readiness Level is important')).toBeNull();
    expect(parseCallTrlRange('TRL')).toBeNull();
  });

  test('numbers without a TRL word are not a range (no guessing from "5-6 seviye")', () => {
    expect(parseCallTrlRange('5-6 teknoloji hazırlık seviyesine ulaşılması beklenir')).toBeNull();
    expect(parseCallTrlRange('Budget 6-8 million EUR')).toBeNull();
  });

  test('numbers outside 1..9 or a reversed range are ignored', () => {
    expect(parseCallTrlRange('TRL 10')).toBeNull();
    expect(parseCallTrlRange('TRL 0-3')).toBeNull();
    expect(parseCallTrlRange('TRL 1-10')).toBeNull();
    expect(parseCallTrlRange('TRL 8-6')).toBeNull();
    expect(parseCallTrlRange('TRL 10 then TRL 7')).toEqual({ min: 7, max: 7 });
  });

  test('empty or missing text', () => {
    expect(parseCallTrlRange('')).toBeNull();
    expect(parseCallTrlRange(null)).toBeNull();
    expect(parseCallTrlRange(undefined)).toBeNull();
  });
});
