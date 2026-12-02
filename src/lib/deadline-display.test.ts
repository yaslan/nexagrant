import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CALL_DEADLINE_TZ, deadlineDisplay } from './deadline-display';

// The reader's clock is the machine's. On a machine already on Brussels time, a "local" that was
// really Brussels would pass every check below, so the zone is pinned to UTC+3 for this file
// (Istanbul has no DST since 2016). Then local and Brussels differ on every machine.
const ORIGINAL_TZ = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'Asia/Istanbul';
});
afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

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

  it('keeps the reader clock apart from Brussels time (a Brussels-zone "local" must fail here)', () => {
    // Pinned to Asia/Istanbul (UTC+3): 21:59 UTC is 00:59 on 2 Dec for the reader, 22:59 in Brussels.
    const r = deadlineDisplay('2026-12-01T21:59:00Z', 'en-US');
    expect(r.known).toBe(true);
    if (!r.known) return;
    expect(r.local).toContain('12:59');
    expect(r.local).toContain('Dec 2, 2026');
    expect(r.brussels).toContain('Dec 1, 2026');
    expect(r.local).not.toBe(r.brussels);
  });

  it('gives a local rendering as well as the Brussels one', () => {
    const r = deadlineDisplay('2026-06-15T12:00:00Z', 'tr-TR');
    expect(r.known).toBe(true);
    if (!r.known) return;
    expect(r.local.length).toBeGreaterThan(0);
    expect(r.brussels.length).toBeGreaterThan(0);
  });
});
