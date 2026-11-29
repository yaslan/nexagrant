import { describe, expect, test } from 'vitest';
import { createTranslator } from 'next-intl';
import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';
import {
  PREP_WARNING_THRESHOLD_DAYS,
  calendarDaysUntil,
  computePrepWarning,
  prepWarningMessage,
} from '@/lib/calls/prep-warning';

/**
 * NG-47 (BE-06): the preparation-time warning. It fires when fewer calendar days are left than
 * the threshold, both days read in the deadline's own zone (deadlineTz), from the UTC deadline.
 */

const BXL = 'Europe/Brussels';
const day = 24 * 60 * 60 * 1000;

function stages(...items: Array<{ stage: number; at: string; tz?: string }>) {
  return items;
}

describe('computePrepWarning — fires', () => {
  test('a deadline 10 days away warns, with daysLeft, threshold, stage and zone', () => {
    const now = new Date('2026-11-30T09:00:00Z');
    const w = computePrepWarning({
      deadlines: stages({ stage: 1, at: '2026-12-10T16:00:00Z', tz: BXL }),
      nextDeadlineAt: new Date('2026-12-10T16:00:00Z'),
      now,
    });
    expect(w).toEqual({
      reason: 'SHORT_PREPARATION',
      daysLeft: 10,
      thresholdDays: PREP_WARNING_THRESHOLD_DAYS,
      deadlineAt: '2026-12-10T16:00:00.000Z',
      deadlineTz: BXL,
      stage: 1,
    });
  });

  test('a deadline later today warns with daysLeft 0', () => {
    const w = computePrepWarning({
      deadlines: stages({ stage: 1, at: '2026-11-30T16:00:00Z', tz: BXL }),
      nextDeadlineAt: null,
      now: new Date('2026-11-30T09:00:00Z'),
    });
    expect(w?.daysLeft).toBe(0);
  });

  test('one day under the threshold warns', () => {
    const now = new Date('2026-01-01T09:00:00Z');
    const at = new Date(now.getTime() + (PREP_WARNING_THRESHOLD_DAYS - 1) * day).toISOString();
    const w = computePrepWarning({ deadlines: stages({ stage: 1, at, tz: BXL }), nextDeadlineAt: null, now });
    expect(w?.daysLeft).toBe(PREP_WARNING_THRESHOLD_DAYS - 1);
  });

  test('a two-stage topic warns about the next upcoming stage, not a past one', () => {
    const w = computePrepWarning({
      deadlines: stages(
        { stage: 1, at: '2026-11-01T16:00:00Z', tz: BXL },
        { stage: 2, at: '2026-12-05T16:00:00Z', tz: BXL },
      ),
      nextDeadlineAt: new Date('2026-11-01T16:00:00Z'),
      now: new Date('2026-11-30T09:00:00Z'),
    });
    expect(w?.stage).toBe(2);
    expect(w?.daysLeft).toBe(5);
  });

  test('a custom threshold is honoured', () => {
    const w = computePrepWarning({
      deadlines: stages({ stage: 1, at: '2027-01-29T16:00:00Z', tz: BXL }),
      nextDeadlineAt: null,
      now: new Date('2026-11-30T09:00:00Z'),
      thresholdDays: 90,
    });
    expect(w?.thresholdDays).toBe(90);
    expect(w?.daysLeft).toBe(60);
  });

  test('only nextDeadlineAt (no stage list) still warns, zone unknown', () => {
    const w = computePrepWarning({
      deadlines: [],
      nextDeadlineAt: new Date('2026-12-03T16:00:00Z'),
      now: new Date('2026-11-30T09:00:00Z'),
    });
    expect(w).toMatchObject({ daysLeft: 3, deadlineTz: null, stage: 1 });
  });
});

describe('computePrepWarning — does not fire', () => {
  test('exactly the threshold left: no warning', () => {
    const now = new Date('2026-01-01T09:00:00Z');
    const at = new Date(now.getTime() + PREP_WARNING_THRESHOLD_DAYS * day).toISOString();
    expect(computePrepWarning({ deadlines: stages({ stage: 1, at, tz: BXL }), nextDeadlineAt: null, now })).toBeNull();
  });

  test('a deadline far away: no warning', () => {
    expect(
      computePrepWarning({
        deadlines: stages({ stage: 1, at: '2027-09-15T15:00:00Z', tz: BXL }),
        nextDeadlineAt: new Date('2027-09-15T15:00:00Z'),
        now: new Date('2026-11-30T09:00:00Z'),
      }),
    ).toBeNull();
  });

  test('every deadline passed: no warning (a closed call is not a preparation problem)', () => {
    expect(
      computePrepWarning({
        deadlines: stages({ stage: 1, at: '2026-11-29T16:00:00Z', tz: BXL }),
        nextDeadlineAt: new Date('2026-11-29T16:00:00Z'),
        now: new Date('2026-11-30T09:00:00Z'),
      }),
    ).toBeNull();
  });

  test('no deadline at all: no warning', () => {
    expect(computePrepWarning({ deadlines: null, nextDeadlineAt: null, now: new Date() })).toBeNull();
  });

  test('malformed stage rows are ignored, not thrown on', () => {
    expect(
      computePrepWarning({
        deadlines: [null, 'x', { stage: 1 }, { stage: 2, at: 'not a date' }],
        nextDeadlineAt: null,
        now: new Date('2026-11-30T09:00:00Z'),
      }),
    ).toBeNull();
  });
});

describe('calendarDaysUntil — days are counted in the deadline zone', () => {
  test('late evening in Brussels is already the next day there, though still the same UTC day', () => {
    // 23:30 UTC on 30 Nov = 00:30 on 1 Dec in Brussels (UTC+1). Deadline 2 Dec 17:00 Brussels.
    const now = new Date('2026-11-30T23:30:00Z');
    const deadline = new Date('2026-12-02T16:00:00Z');
    expect(calendarDaysUntil(now, deadline, BXL)).toBe(1);
    expect(calendarDaysUntil(now, deadline, 'UTC')).toBe(2);
  });

  test('across the DST change (end of October) a day is still one day', () => {
    expect(calendarDaysUntil(new Date('2026-10-24T10:00:00Z'), new Date('2026-10-26T10:00:00Z'), BXL)).toBe(2);
  });

  test('an unknown zone falls back to UTC instead of throwing', () => {
    const w = computePrepWarning({
      deadlines: stages({ stage: 1, at: '2026-12-03T16:00:00Z', tz: 'Mars/Olympus' }),
      nextDeadlineAt: null,
      now: new Date('2026-11-30T09:00:00Z'),
    });
    expect(w).toMatchObject({ daysLeft: 3, deadlineTz: null });
  });
});

describe('prepWarningMessage', () => {
  test('null in, null out', () => {
    expect(prepWarningMessage(null, () => 'x')).toBeNull();
  });

  test('passes days, threshold and stage to the translator under callPrep.shortPreparation', () => {
    const calls: Array<[string, Record<string, string | number> | undefined]> = [];
    const msg = prepWarningMessage(
      { reason: 'SHORT_PREPARATION', daysLeft: 4, thresholdDays: 60, deadlineAt: '2026-12-04T16:00:00.000Z', deadlineTz: BXL, stage: 1 },
      (key, values) => {
        calls.push([key, values]);
        return `${key}:${values?.days}/${values?.threshold}`;
      },
    );
    expect(msg).toBe('shortPreparation:4/60');
    expect(calls).toEqual([['shortPreparation', { days: 4, threshold: 60, stage: 1 }]]);
  });

  test.each([
    ['tr', trMessages, 4, 'Hazırlık süresi kısa: 1. aşama son tarihine 4 gün kaldı. Bu tür bir başvuru için önerilen en az süre 60 gün.'],
    ['tr', trMessages, 0, 'Hazırlık süresi kısa: 1. aşamanın son tarihi bugün. Bu tür bir başvuru için önerilen en az süre 60 gün.'],
    ['en', enMessages, 1, 'Short preparation time: 1 day left to the stage 1 deadline. The suggested minimum for this kind of proposal is 60 days.'],
    ['en', enMessages, 4, 'Short preparation time: 4 days left to the stage 1 deadline. The suggested minimum for this kind of proposal is 60 days.'],
  ])('renders with the real %s catalogue (days=%i)', (locale, messages, days, expected) => {
    const t = createTranslator({ locale, messages, namespace: 'callPrep' });
    const warning = { reason: 'SHORT_PREPARATION' as const, daysLeft: days, thresholdDays: 60, deadlineAt: '2026-12-04T16:00:00.000Z', deadlineTz: BXL, stage: 1 };
    expect(prepWarningMessage(warning, (key, values) => t(key, values))).toBe(expected);
  });
});
