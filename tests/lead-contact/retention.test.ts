import { describe, expect, test } from 'vitest';
import {
  leadContactPurgeCutoff,
  purgeableLeadContactWhere,
  LEAD_CONTACT_PURGED,
} from '@/lib/lead-contact/retention';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-08T04:05:00.000Z');

describe('lead contact retention (NG-496 Q4)', () => {
  test('cutoff is now minus the window, in whole days', () => {
    const cutoff = leadContactPurgeCutoff(NOW, 180);
    expect(cutoff.getTime()).toBe(NOW.getTime() - 180 * DAY_MS);
  });

  test('a row hidden 181 days ago is before the cutoff; one hidden 179 days ago is not', () => {
    const cutoff = leadContactPurgeCutoff(NOW, 180);
    const hidden181 = new Date(NOW.getTime() - 181 * DAY_MS);
    const hidden179 = new Date(NOW.getTime() - 179 * DAY_MS);
    expect(hidden181.getTime() < cutoff.getTime()).toBe(true);
    expect(hidden179.getTime() < cutoff.getTime()).toBe(false);
  });

  test('a zero, fractional or negative window is refused (no filterless delete)', () => {
    expect(() => leadContactPurgeCutoff(NOW, 0)).toThrow(RangeError);
    expect(() => leadContactPurgeCutoff(NOW, -5)).toThrow(RangeError);
    expect(() => leadContactPurgeCutoff(NOW, 1.5)).toThrow(RangeError);
  });

  test('the purge filter matches only hidden rows older than the cutoff', () => {
    const cutoff = leadContactPurgeCutoff(NOW, 180);
    expect(purgeableLeadContactWhere(cutoff)).toEqual({ deletedAt: { not: null, lt: cutoff } });
  });

  test('an invalid cutoff is refused', () => {
    expect(() => purgeableLeadContactWhere(new Date('nope'))).toThrow(RangeError);
  });

  test('the audit type is its own, not an opt-out type', () => {
    expect(LEAD_CONTACT_PURGED).toBe('lead_contact.purged');
  });
});
