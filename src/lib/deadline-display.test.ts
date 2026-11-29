import { describe, expect, it } from 'vitest';
import { CALL_DEADLINE_TZ, deadlineDisplay } from './deadline-display';

describe('deadlineDisplay', () => {
  it('is unknown for a missing or unparsable deadline', () => {
    expect(deadlineDisplay(null, 'tr-TR')).toEqual({ known: false });
    expect(deadlineDisplay(undefined, 'en-US')).toEqual({ known: false });
    expect(deadlineDisplay('', 'en-US')).toEqual({ known: false });
    expect(deadlineDisplay('not-a-date', 'en-US')).toEqual({ known: false });
  });

  it('shows Brussels time for a UTC instant (CET, UTC+1 in December)', () => {
    // 21:59 UTC on 1 Dec 2026 is 22:59 in Brussels.
    const r = deadlineDisplay('2026-12-01T21:59:00Z', 'en-US');
    expect(r.known).toBe(true);
    if (!r.known) return;
    expect(CALL_DEADLINE_TZ).toBe('Europe/Brussels');
    expect(r.brussels).toContain('10:59');
    expect(r.brussels).toContain('PM');
  });

  it('gives a local rendering as well as the Brussels one', () => {
    const r = deadlineDisplay('2026-06-15T12:00:00Z', 'tr-TR');
    expect(r.known).toBe(true);
    if (!r.known) return;
    expect(r.local.length).toBeGreaterThan(0);
    expect(r.brussels.length).toBeGreaterThan(0);
  });
});
