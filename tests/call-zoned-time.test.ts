import { describe, expect, it } from 'vitest';
import { formatCallTime, resolveZone } from '@/components/calls/zoned-time';

// 15 Jan 2027 14:00 UTC is 15:00 in Brussels (CET, UTC+1), 17:00 in Istanbul (UTC+3)
// and 09:00 in New York (EST, UTC-5).
const INSTANT = '2027-01-15T14:00:00Z';

describe('formatCallTime', () => {
  it('renders the record zone wall clock, not the UTC one', () => {
    const parts = formatCallTime(INSTANT, 'en', 'Europe/Brussels', null);
    expect(parts?.zone).toBe('Europe/Brussels');
    expect(parts?.source).toContain('15:00');
    expect(parts?.source).not.toContain('14:00');
  });

  it('renders an Istanbul record in Istanbul time, not Brussels time', () => {
    const parts = formatCallTime(INSTANT, 'tr', 'Europe/Istanbul', null);
    expect(parts?.zone).toBe('Europe/Istanbul');
    expect(parts?.source).toContain('17:00');
  });

  it('adds the viewer zone next to the record zone when the viewer is elsewhere', () => {
    const parts = formatCallTime(INSTANT, 'en', 'Europe/Brussels', 'America/New_York');
    expect(parts?.source).toContain('15:00');
    expect(parts?.local).toContain('09:00');
  });

  it('omits the viewer line when the viewer is already in the record zone or the zone is unknown', () => {
    expect(formatCallTime(INSTANT, 'tr', 'Europe/Brussels', 'Europe/Brussels')?.local).toBeNull();
    expect(formatCallTime(INSTANT, 'tr', 'Europe/Brussels', null)?.local).toBeNull();
  });

  it('uses the Turkish date order for tr and returns null for an unparsable value', () => {
    const parts = formatCallTime(INSTANT, 'tr', 'Europe/Brussels', null);
    expect(parts?.source).toContain('2027');
    expect(parts?.source).toContain('15:00');
    expect(formatCallTime('not-a-date', 'en', 'Europe/Brussels', null)).toBeNull();
  });

  it('falls back to UTC, and says so, when the record has no zone', () => {
    const parts = formatCallTime(INSTANT, 'en', null, null);
    expect(parts?.zone).toBe('UTC');
    expect(parts?.source).toContain('14:00');
  });
});

describe('resolveZone', () => {
  it('keeps a valid IANA zone and replaces an unknown one with UTC', () => {
    expect(resolveZone('Europe/Istanbul')).toBe('Europe/Istanbul');
    expect(resolveZone('Mars/Olympus')).toBe('UTC');
    expect(resolveZone('')).toBe('UTC');
    expect(resolveZone(undefined)).toBe('UTC');
  });
});
