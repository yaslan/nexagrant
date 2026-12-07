import { describe, expect, test } from 'vitest';

import {
  parseCallTrlRange,
  resolveTopicTrl,
  withCallTrlRange,
} from '@/lib/call-trl-text';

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
    // Turkish range words (review NG-485 #1): "ile"/"ila … arasında" are ranges.
    ['TRL 4 ile 6 arasında', { min: 4, max: 6 }],
    ['TRL 4 ila 6', { min: 4, max: 6 }],
    ['TRL 6 ile 8 arasında', { min: 6, max: 8 }],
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

  // Review #1 (blocker): open-ended and alternative forms must NOT collapse to one value.
  test.each([
    'TRL 6+',
    'TRL 6 +',
    'TRL 6 veya üzeri',
    'TRL 6 ve üzeri',
    'TRL 6 ve üstü',
    'TRL 6 veya daha yüksek',
    'TRL 6 or above',
    'TRL 6 and higher',
    'TRL 6 or more',
  ])('open-ended "%s" is not shown as an exact value', (text) => {
    expect(parseCallTrlRange(text)).toBeNull();
  });

  test.each([
    'TRL 5 veya 6',
    'TRL 5 or 6',
    'TRL 6 ve 8 arasında',
    'TRL 5 ve TRL 6 bekleniyor',
  ])('alternative "%s" is ambiguous, so it is not shown', (text) => {
    expect(parseCallTrlRange(text)).toBeNull();
  });

  // Review #4: "TRL 2 projects funded" is a count of projects, not a readiness level.
  test.each([
    'TRL 2 projects funded',
    'TRL 3 projeye fon verilecek',
    'TRL 4 calls per year',
  ])('"%s" is a count, not a TRL level', (text) => {
    expect(parseCallTrlRange(text)).toBeNull();
  });

  test('empty or missing text', () => {
    expect(parseCallTrlRange('')).toBeNull();
    expect(parseCallTrlRange(null)).toBeNull();
    expect(parseCallTrlRange(undefined)).toBeNull();
  });
});

// Review #2: the range is read from the ORIGINAL text, before the Turkish translation.
describe('withCallTrlRange', () => {
  test('derives the range from the original (English) description', () => {
    const [topic] = withCallTrlRange([
      { identifier: 'X', description: 'Technology Readiness Level 6-8 expected' },
    ]);
    expect(topic?.trlRange).toEqual({ min: 6, max: 8 });
  });

  test('a topic without a stated TRL gets trlRange null', () => {
    const [topic] = withCallTrlRange([{ identifier: 'Y', description: 'no level here' }]);
    expect(topic?.trlRange).toBeNull();
  });

  test('the Turkish translation alone loses the range, so the order matters', () => {
    // Why the range must be derived before translation: the Turkish wording is not parsed.
    expect(parseCallTrlRange('Teknoloji Hazırlık Seviyesi 6-8')).toBeNull();
  });
});

// Review #3: a stored Topic.trl always wins over the text-derived range.
describe('resolveTopicTrl', () => {
  test('a stored Topic.trl is shown even when the text states a different range', () => {
    expect(resolveTopicTrl({ trl: 7, trlRange: { min: 6, max: 8 } })).toEqual({
      kind: 'stored',
      n: 7,
    });
  });

  test('a stored value of 0 is still stored (not treated as missing)', () => {
    expect(resolveTopicTrl({ trl: 0, trlRange: { min: 6, max: 8 } })).toEqual({
      kind: 'stored',
      n: 0,
    });
  });

  test('no stored value → the text range is shown', () => {
    expect(resolveTopicTrl({ trl: null, trlRange: { min: 6, max: 8 } })).toEqual({
      kind: 'range',
      min: 6,
      max: 8,
    });
  });

  test('no stored value and no range → unknown', () => {
    expect(resolveTopicTrl({ trl: null, trlRange: null })).toEqual({ kind: 'unknown' });
    expect(resolveTopicTrl({})).toEqual({ kind: 'unknown' });
  });
});
