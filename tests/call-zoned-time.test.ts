import { describe, expect, it } from 'vitest';
import { formatCallTime } from '@/components/calls/zoned-time';

// 15 Jan 2027 14:00 UTC is 15:00 in Brussels (CET, UTC+1) and 09:00 in New York (EST, UTC-5).
const INSTANT = '2027-01-15T14:00:00Z';

describe('formatCallTime', () => {
  it('renders the Brussels wall clock, not the UTC one', () => {
    const parts = formatCallTime(INSTANT, 'en', null);
    expect(parts?.brussels).toContain('15:00');
    expect(parts?.brussels).not.toContain('14:00');
  });

  it('adds the viewer zone next to Brussels when the viewer is elsewhere', () => {
    const parts = formatCallTime(INSTANT, 'en', 'America/New_York');
    expect(parts?.brussels).toContain('15:00');
    expect(parts?.local).toContain('09:00');
  });

  it('omits the viewer line when the viewer is already in Brussels or the zone is unknown', () => {
    expect(formatCallTime(INSTANT, 'tr', 'Europe/Brussels')?.local).toBeNull();
    expect(formatCallTime(INSTANT, 'tr', null)?.local).toBeNull();
  });

  it('uses the Turkish date order for tr and returns null for an unparsable value', () => {
    const parts = formatCallTime(INSTANT, 'tr', null);
    expect(parts?.brussels).toContain('2027');
    expect(parts?.brussels).toContain('15:00');
    expect(formatCallTime('not-a-date', 'en', null)).toBeNull();
  });
});
