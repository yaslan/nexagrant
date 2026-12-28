/**
 * NG-644 Ö-1 / Ö-2 — how a deadline text is read. Only SEDIA's `+0000` label means "Brussels wall
 * clock"; no suffix also means Brussels wall clock; `Z`, `+00:00` and every other offset are real
 * offsets and are applied. Impossible dates and times are null, never moved to the next day.
 */
import { describe, expect, it } from 'vitest';
import { brusselsDeadlineToIso } from '../src/lib/call-deadline-time';

describe('brusselsDeadlineToIso: SEDIA label and no suffix are Brussels wall-clock time', () => {
  it.each([
    ['2027-06-15T12:30:00.000+0000', '2027-06-15T10:30:00.000Z'],
    ['2027-01-20T14:00:00.000+0000', '2027-01-20T13:00:00.000Z'],
    ['2027-06-15 12:30', '2027-06-15T10:30:00.000Z'],
    ['2027-06-15T12:30', '2027-06-15T10:30:00.000Z'],
    ['2027-06-15T12:30:45', '2027-06-15T10:30:45.000Z'],
  ])('%s → %s', (raw, iso) => {
    expect(brusselsDeadlineToIso(raw)).toBe(iso);
  });
});

describe('brusselsDeadlineToIso: a real offset is applied, not ignored', () => {
  it.each([
    ['2027-06-15T15:00:00Z', '2027-06-15T15:00:00.000Z'],
    ['2027-06-15T15:00:00.000Z', '2027-06-15T15:00:00.000Z'],
    ['2027-01-20T23:59:00-05:00', '2027-01-21T04:59:00.000Z'],
    ['2027-06-15T17:00:00+02:00', '2027-06-15T15:00:00.000Z'],
    ['2027-06-15T17:00:00+0200', '2027-06-15T15:00:00.000Z'],
    ['2027-01-20T17:00:00+01:00', '2027-01-20T16:00:00.000Z'],
    ['2027-06-15T17:00:00+00:00', '2027-06-15T17:00:00.000Z'],
  ])('%s → %s', (raw, iso) => {
    expect(brusselsDeadlineToIso(raw)).toBe(iso);
  });

  it('a real UTC midnight is a time, not the day-only 17:00 Brussels marker', () => {
    expect(brusselsDeadlineToIso('2027-06-15T00:00:00Z')).toBe('2027-06-15T00:00:00.000Z');
    expect(brusselsDeadlineToIso('2027-06-15T00:00:00+00:00')).toBe('2027-06-15T00:00:00.000Z');
  });

  it('the SEDIA label midnight is the day-only marker: 17:00 Brussels', () => {
    expect(brusselsDeadlineToIso('2027-06-15T00:00:00.000+0000')).toBe('2027-06-15T15:00:00.000Z');
  });
});

describe('brusselsDeadlineToIso: the day-only forms', () => {
  it.each([
    ['2027-01-20', '2027-01-20T16:00:00.000Z'],
    ['2027-06-15', '2027-06-15T15:00:00.000Z'],
    ['2027-03-28', '2027-03-28T15:00:00.000Z'],
    ['2027-10-31', '2027-10-31T16:00:00.000Z'],
    ['2028-02-29', '2028-02-29T16:00:00.000Z'],
    ['2027-06-15T00:00:00.000+0000', '2027-06-15T15:00:00.000Z'],
  ])('%s → %s', (raw, iso) => {
    expect(brusselsDeadlineToIso(raw)).toBe(iso);
  });
});

describe('brusselsDeadlineToIso: text that is not a real date or time is null (Ö-2)', () => {
  it.each([
    '',
    'not a date',
    '2027-06-15garbage',
    '2027-06-15T15:00:00Zjunk',
    '2027-06-15T15:00:00+0000junk',
    '2027-02-31',
    '2027-04-31',
    '2027-02-29',
    '2027-13-40',
    '2027-06-15T25:00',
    '2027-06-15T12:61',
    '2027-06-15T12:30:61',
    '2027-06-15T12:30:00+25:00',
    '2027-06-15T12:30:00+02:75',
  ])('%j → null', (raw) => {
    expect(brusselsDeadlineToIso(raw)).toBeNull();
  });
});
