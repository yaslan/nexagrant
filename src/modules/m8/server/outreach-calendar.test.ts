import { describe, expect, it } from 'vitest';
import { buildOutreachCalendars, calendarLine, type CalendarStepRow } from './outreach-calendar';

const DAY = 86_400_000;
const INVITED = new Date('2026-12-01T09:00:00Z');

const row = (over: Partial<CalendarStepRow>): CalendarStepRow => ({
  id: 'st',
  seatId: 'seat-1',
  seriesId: 'series-1',
  organizationId: 'org-1',
  day: 1,
  dueAt: INVITED,
  status: 'PENDING',
  outcome: null,
  createdAt: INVITED,
  ...over,
});

/** One full series of four steps, day 1 drafted, the rest planned. */
function series(seriesId: string, createdAt: Date, over: Partial<CalendarStepRow> = {}): CalendarStepRow[] {
  return [1, 5, 10, 14].map((day) =>
    row({
      id: `${seriesId}-d${day}`,
      seriesId,
      day,
      dueAt: new Date(createdAt.getTime() + (day - 1) * DAY),
      createdAt,
      status: day === 1 ? 'DRAFTED' : 'PENDING',
      ...over,
    }),
  );
}

describe('calendarLine (NG-19 FE-3.3)', () => {
  it('names every status and outcome the calendar shows', () => {
    expect(calendarLine({ status: 'PENDING', outcome: null })).toBe('PLANNED');
    expect(calendarLine({ status: 'DRAFTED', outcome: null })).toBe('DRAFT_READY');
    expect(calendarLine({ status: 'SENT', outcome: null })).toBe('MARKED_SENT');
    expect(calendarLine({ status: 'DONE', outcome: 'NO_RESPONSE' })).toBe('NO_RESPONSE');
    expect(calendarLine({ status: 'CANCELLED', outcome: 'ACCEPTED' })).toBe('ACCEPTED');
    expect(calendarLine({ status: 'CANCELLED', outcome: 'DECLINED' })).toBe('DECLINED');
    expect(calendarLine({ status: 'CANCELLED', outcome: 'MISSED' })).toBe('MISSED');
    expect(calendarLine({ status: 'CANCELLED', outcome: 'SUPERSEDED' })).toBe('SUPERSEDED');
  });
});

describe('buildOutreachCalendars (NG-19 FE-3.3)', () => {
  const seat = { id: 'seat-1', status: 'INVITED', organizationId: 'org-1' };

  it('shows the four days in order, day 1 ready and markable on an invited seat', () => {
    const cal = buildOutreachCalendars(series('series-1', INVITED), [seat])['seat-1']!;
    expect(cal.days.map((d) => d.day)).toEqual([1, 5, 10, 14]);
    expect(cal.days[0]).toMatchObject({ line: 'DRAFT_READY', markable: true, kind: 'INVITE' });
    expect(cal.days[1]).toMatchObject({ line: 'PLANNED', markable: false, kind: 'REMINDER' });
    expect(cal.days[3]).toMatchObject({ kind: 'CLOSE' });
    expect(cal.days[0]!.dueAt).toBe(INVITED.toISOString());
  });

  it('marks no draft as markable once the seat was declined, but keeps the line readable', () => {
    const declined = { ...seat, status: 'DECLINED' };
    const cal = buildOutreachCalendars(series('series-1', INVITED), [declined])['seat-1']!;
    expect(cal.days[0]).toMatchObject({ line: 'DRAFT_READY', markable: false });
  });

  it('shows the latest series of a seat only (a re-invitation opens a new one)', () => {
    const old = series('series-old', new Date('2026-11-01T09:00:00Z'), { status: 'CANCELLED', outcome: 'DECLINED' });
    const fresh = series('series-new', INVITED);
    const cal = buildOutreachCalendars([...old, ...fresh], [seat])['seat-1']!;
    expect(cal.seriesId).toBe('series-new');
    expect(cal.days.every((d) => d.stepId.startsWith('series-new'))).toBe(true);
  });

  it('gives no calendar to a seat with no rows', () => {
    expect(buildOutreachCalendars([], [seat])).toEqual({});
  });

  it('a marked step (SENT) is shown as marked and is not markable again', () => {
    const rows = series('series-1', INVITED, { status: 'SENT' });
    const cal = buildOutreachCalendars(rows.map((r) => (r.day === 1 ? { ...r, status: 'SENT' as const } : r)), [seat])['seat-1']!;
    expect(cal.days[0]).toMatchObject({ line: 'MARKED_SENT', markable: false });
  });

  // NG-538: a closed series is never markable, even on an INVITED seat of the same organisation.
  it('NG-538: a draft of a closed series (its reminder cancelled as DECLINED) is not markable on an INVITED seat', () => {
    const closed = series('series-1', INVITED).map((r) =>
      r.day === 5 ? { ...r, status: 'CANCELLED' as const, outcome: 'DECLINED' as const } : r,
    );
    const cal = buildOutreachCalendars(closed, [seat])['seat-1']!;
    expect(cal.days[0]).toMatchObject({ line: 'DRAFT_READY', markable: false });
  });

  it('NG-538: a series closed by its close step (DONE, NO_RESPONSE) is not markable', () => {
    const closed = series('series-1', INVITED).map((r) =>
      r.day === 14 ? { ...r, status: 'DONE' as const, outcome: 'NO_RESPONSE' as const } : r,
    );
    const cal = buildOutreachCalendars(closed, [seat])['seat-1']!;
    expect(cal.days[0]).toMatchObject({ line: 'DRAFT_READY', markable: false });
  });

  it('NG-538: a series with only MISSED reminders stays open, its draft stays markable', () => {
    const open = series('series-1', INVITED).map((r) =>
      r.day === 5 ? { ...r, status: 'CANCELLED' as const, outcome: 'MISSED' as const } : r,
    );
    const cal = buildOutreachCalendars(open, [seat])['seat-1']!;
    expect(cal.days[0]).toMatchObject({ line: 'DRAFT_READY', markable: true });
  });
});

describe("NG-577: the app's own send on the calendar", () => {
  const seat = { id: 'seat-1', status: 'INVITED', organizationId: 'org-1' };
  const NOW = new Date('2026-12-16T12:00:00Z');
  const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
  const day1 = (over: Partial<CalendarStepRow>, s = seat) => buildOutreachCalendars([row(over)], [s], NOW)['seat-1']!.days[0]!;

  it('a send in flight offers no action', () => {
    expect(day1({ status: 'SENDING', sendClaimedAt: minutesAgo(1) })).toMatchObject({ line: 'SENDING', markable: false, draftable: false });
  });

  it('an abandoned send reads as unconfirmed before the sweep and may be marked sent, not drafted', () => {
    expect(day1({ status: 'SENDING', sendClaimedAt: minutesAgo(14) }).line).toBe('SENDING');
    expect(day1({ status: 'SENDING', sendClaimedAt: minutesAgo(15) })).toMatchObject({ line: 'SEND_UNCONFIRMED', markable: true, draftable: false });
  });

  it('an unconfirmed send offers both actions while the seat stands, none once it was declined', () => {
    expect(day1({ status: 'SEND_UNCONFIRMED' })).toMatchObject({ line: 'SEND_UNCONFIRMED', markable: true, draftable: true });
    expect(day1({ status: 'SEND_UNCONFIRMED' }, { ...seat, status: 'DECLINED' })).toMatchObject({ line: 'SEND_UNCONFIRMED', markable: false, draftable: false });
  });

  it("tells the app's send from the user's mark", () => {
    expect(day1({ status: 'SENT', sendAcceptedAt: minutesAgo(5) })).toMatchObject({ line: 'APP_SENT', markable: false, draftable: false });
    expect(day1({ status: 'SENT', sendAcceptedAt: null }).line).toBe('MARKED_SENT');
  });
});
