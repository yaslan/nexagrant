import { describe, expect, test } from 'vitest';
import { agencyLabel, parseVerifiedDate } from '@/lib/regional-programs/input';

/** NG-637 — the admin's date and agency label rules, pure (no database). */
describe('parseVerifiedDate', () => {
  const now = new Date('2026-12-28T23:59:00Z');

  test('today (UTC) is accepted, stored as UTC midnight', () => {
    const r = parseVerifiedDate('2026-12-28', now);
    expect(r).toEqual({ ok: true, date: new Date(Date.UTC(2026, 11, 28)) });
  });

  test('a day after today (UTC) is a future date and is refused', () => {
    expect(parseVerifiedDate('2026-12-29', now)).toEqual({ ok: false, error: 'future_date' });
    expect(parseVerifiedDate('2027-01-01', now)).toEqual({ ok: false, error: 'future_date' });
  });

  test('a day that does not exist in the calendar is invalid, not rolled over', () => {
    expect(parseVerifiedDate('2026-02-31', now)).toEqual({ ok: false, error: 'invalid_date' });
    expect(parseVerifiedDate('2026-13-01', now)).toEqual({ ok: false, error: 'invalid_date' });
  });

  test('only the YYYY-MM-DD shape is accepted', () => {
    expect(parseVerifiedDate('2026-1-5', now)).toEqual({ ok: false, error: 'invalid_date' });
    expect(parseVerifiedDate('28.12.2026', now)).toEqual({ ok: false, error: 'invalid_date' });
    expect(parseVerifiedDate('2026-12-28T10:00:00Z', now)).toEqual({ ok: false, error: 'invalid_date' });
    expect(parseVerifiedDate('', now)).toEqual({ ok: false, error: 'invalid_date' });
  });
});

describe('agencyLabel', () => {
  test('the abbreviation is shown when present', () => {
    expect(agencyLabel({ abbreviation: 'İSTKA', nameTr: 'İstanbul Kalkınma Ajansı' })).toBe('İSTKA');
  });

  test('a null or blank abbreviation falls back to the full name, never blank or "null"', () => {
    expect(agencyLabel({ abbreviation: null, nameTr: 'Zafer Kalkınma Ajansı' })).toBe('Zafer Kalkınma Ajansı');
    expect(agencyLabel({ abbreviation: '   ', nameTr: 'Karacadağ Kalkınma Ajansı' })).toBe('Karacadağ Kalkınma Ajansı');
  });
});
