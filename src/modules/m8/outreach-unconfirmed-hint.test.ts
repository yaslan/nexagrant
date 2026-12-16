import { describe, expect, it } from 'vitest';
import { buildOutreachCalendars, type CalendarStepRow } from './server/outreach-calendar';
import { showsUnconfirmedHint } from './outreach-unconfirmed-hint';

const DAY = 86_400_000;
const INVITED = new Date('2026-12-01T09:00:00Z');
const NOW = new Date('2026-12-16T12:00:00Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

const row = (over: Partial<CalendarStepRow>): CalendarStepRow => ({
  id: 'st',
  seatId: 'seat-1',
  seriesId: 'series-1',
  organizationId: 'org-1',
  day: 1,
  dueAt: INVITED,
  status: 'DRAFTED',
  outcome: null,
  createdAt: INVITED,
  ...over,
});

const seat = { id: 'seat-1', status: 'INVITED', organizationId: 'org-1' };

/** The day-1 line of a one-step-in-view series, as the screen computes it. */
function day1(rows: CalendarStepRow[], s = seat) {
  const cal = buildOutreachCalendars(rows, [s], NOW)['seat-1']!;
  const d = cal.days.find((x) => x.day === 1)!;
  return d;
}

describe('NG-577 B2: the unconfirmed hint shows only for the buttons on screen', () => {
  it('shows the hint when both "I sent it" and "Back to draft" are on screen', () => {
    const d = day1([row({ status: 'SEND_UNCONFIRMED' })]);
    expect(d).toMatchObject({ line: 'SEND_UNCONFIRMED', markable: true, draftable: true });
    expect(showsUnconfirmedHint(d.line, true, d)).toBe(true);
  });

  it('shows no hint for a worker that died mid-send before the sweep: "I sent it" only, the line label stays', () => {
    const d = day1([row({ status: 'SENDING', sendClaimedAt: minutesAgo(15) })]);
    expect(d).toMatchObject({ line: 'SEND_UNCONFIRMED', markable: true, draftable: false });
    expect(showsUnconfirmedHint(d.line, true, d)).toBe(false);
  });

  it('shows no hint once the series is closed (a reminder declined): neither button, the line label stays', () => {
    const rows = [
      row({ id: 'st-d1', status: 'SEND_UNCONFIRMED' }),
      row({ id: 'st-d5', day: 5, dueAt: new Date(INVITED.getTime() + 4 * DAY), status: 'CANCELLED', outcome: 'DECLINED' }),
    ];
    const d = day1(rows);
    expect(d).toMatchObject({ line: 'SEND_UNCONFIRMED', markable: false, draftable: false });
    expect(showsUnconfirmedHint(d.line, true, d)).toBe(false);
  });

  it('shows no hint when the seat has answered (declined): neither button, the line label stays', () => {
    const d = day1([row({ status: 'SEND_UNCONFIRMED' })], { ...seat, status: 'DECLINED' });
    expect(d).toMatchObject({ line: 'SEND_UNCONFIRMED', markable: false, draftable: false });
    expect(showsUnconfirmedHint(d.line, true, d)).toBe(false);
  });

  it('shows no hint to a user without the mark permission, even with both buttons available', () => {
    const d = day1([row({ status: 'SEND_UNCONFIRMED' })]);
    expect(showsUnconfirmedHint(d.line, false, d)).toBe(false);
  });

  it('shows no hint on any other line', () => {
    const d = day1([row({ status: 'DRAFTED' })]);
    expect(d.line).toBe('DRAFT_READY');
    expect(showsUnconfirmedHint(d.line, true, { markable: true, draftable: true })).toBe(false);
  });
});
