/**
 * NG-641 — a call with several cut-offs shows the earliest cut-off still ahead, and the last one
 * once every cut-off has passed. A two-stage call keeps its first stage; a single one is unchanged.
 */
import { describe, expect, test } from 'vitest';
import { pickNextDeadline } from '@/lib/call-deadline-stages';
import { detectMultipleCutOff, detectTwoStage } from '@/lib/adapters/schemas/common';

const NOW = new Date('2026-12-28T10:00:00.000Z');
const stage = (at: string) => ({ at });

describe('detectMultipleCutOff', () => {
  test('finds the SEDIA wording in any spelling', () => {
    expect(detectMultipleCutOff('Multiple cut-off')).toBe(true);
    expect(detectMultipleCutOff('multiple cutoff')).toBe(true);
    expect(detectMultipleCutOff('MULTIPLE  CUT OFF')).toBe(true);
    expect(detectMultipleCutOff(undefined, null, 'Single stage')).toBe(false);
  });

  test('is not confused with a two-stage call', () => {
    expect(detectMultipleCutOff('Two-stage')).toBe(false);
    expect(detectTwoStage('Two-stage')).toBe(true);
  });
});

describe('pickNextDeadline', () => {
  test('a multiple cut-off call with one cut-off still ahead shows that one (EDF 2026-11-12 + 2027-02-16 → 2027-02-16 once 2026-11-12 is past)', () => {
    const stages = [stage('2026-11-12T16:00:00.000Z'), stage('2027-02-16T16:00:00.000Z')];
    expect(pickNextDeadline(stages, true, NOW)).toBe('2027-02-16T16:00:00.000Z');
  });

  test('2026-01-27 and 2027-09-22 both listed: 2027-09-22 is the next one still open', () => {
    const stages = [stage('2026-01-27T16:00:00.000Z'), stage('2027-09-22T16:00:00.000Z')];
    expect(pickNextDeadline(stages, true, NOW)).toBe('2027-09-22T16:00:00.000Z');
  });

  test('every cut-off passed: the last one is shown', () => {
    const stages = [stage('2026-01-27T16:00:00.000Z'), stage('2026-06-01T16:00:00.000Z')];
    expect(pickNextDeadline(stages, true, NOW)).toBe('2026-06-01T16:00:00.000Z');
  });

  test('the earliest cut-off that is ahead is picked, not the first listed (order does not matter)', () => {
    const stages = [stage('2027-09-22T16:00:00.000Z'), stage('2027-02-16T16:00:00.000Z')];
    expect(pickNextDeadline(stages, true, NOW)).toBe('2027-02-16T16:00:00.000Z');
  });

  test('a two-stage or single-stage call keeps its first stage (unchanged rule)', () => {
    const stages = [stage('2026-01-27T16:00:00.000Z'), stage('2027-09-22T16:00:00.000Z')];
    expect(pickNextDeadline(stages, false, NOW)).toBe('2026-01-27T16:00:00.000Z');
  });

  test('no stages → null', () => {
    expect(pickNextDeadline([], true, NOW)).toBeNull();
    expect(pickNextDeadline([], false, NOW)).toBeNull();
  });
});
