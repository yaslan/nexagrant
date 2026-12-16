import type { OutreachOutcome, OutreachStepStatus } from '@prisma/client';
import type { TenantTx } from '@/lib/db';
import { isPresentId } from '@/lib/required-id';
import { MAX_OUTREACH_REMINDERS, OUTREACH_DAYS, outreachStepKind, type OutreachStepKind } from './outreach-schedule';
import { closedSeriesIds, visibleDraftedSteps, type DraftSeat } from './outreach-drafts';
import { isAbandonedSend } from './outreach-send-lease';

/**
 * NG-19 (FE-3.3): the read side of the outreach calendar on a seat (Gün 1 / 5 / 10 / 14).
 *
 * The rows are the `OutreachStep` rows that outreach-schedule.ts writes. This file only reads them
 * and turns them into the four lines the screen shows. No day, status or outcome is decided here
 * beyond naming what the row already says; the series rules stay in outreach-schedule.ts.
 *
 * Only the latest series of a seat is shown: a re-invitation after a decline opens a new series, and
 * the calendar of the old one is no longer the user's question.
 */

/** One day of the calendar, as the screen names it. */
export type OutreachCalendarLine =
  /** Due later; the scheduler will draft it on `dueAt`. */
  | 'PLANNED'
  /** A draft is ready to copy and send; the user may mark it sent. */
  | 'DRAFT_READY'
  /** The user marked the draft as sent (DRAFTED → SENT). */
  | 'MARKED_SENT'
  /** The app is sending the mail right now (NG-577). */
  | 'SENDING'
  /** The app sent the mail and the mail server accepted it (NG-577). */
  | 'APP_SENT'
  /** Nobody knows whether the app's mail went out; the user settles it (NG-577). */
  | 'SEND_UNCONFIRMED'
  /** The organisation accepted; the rest of the series is cancelled. */
  | 'ACCEPTED'
  /** The organisation declined; the rest of the series is cancelled. */
  | 'DECLINED'
  /** The seat moved on (another organisation or taken back); the rest is cancelled. */
  | 'SUPERSEDED'
  /** A reminder the scheduler skipped because a run came late. */
  | 'MISSED'
  /** Day 14 with no answer: the series ended unanswered. */
  | 'NO_RESPONSE';

export interface OutreachCalendarDay {
  stepId: string;
  day: number;
  kind: OutreachStepKind;
  /** UTC instant as ISO text; the client formats it in the viewer's zone (seat-drafts.ts does the same). */
  dueAt: string;
  line: OutreachCalendarLine;
  /** True for a DRAFT_READY or SEND_UNCONFIRMED step whose seat still stands: it may be marked sent. */
  markable: boolean;
  /** True for a step stored as SEND_UNCONFIRMED whose seat still stands: it may go back to a draft. */
  draftable: boolean;
}

export interface OutreachCalendar {
  seatId: string;
  seriesId: string;
  days: OutreachCalendarDay[];
  /** The numbers the rule line names (NG-19 O-4), read from the scheduler's constants, not typed in the copy. */
  rule: { maxReminders: number; closeDay: number };
}

export interface CalendarStepRow {
  id: string;
  seatId: string;
  seriesId: string;
  organizationId: string;
  day: number;
  dueAt: Date;
  status: OutreachStepStatus;
  outcome: OutreachOutcome | null;
  createdAt: Date;
  sendClaimedAt?: Date | null;
  sendAcceptedAt?: Date | null;
}

/**
 * Maps one row to its screen line. A DRAFTED row is DRAFT_READY; the markable flag is separate.
 * An abandoned SENDING row already reads as unconfirmed: the sweep only comes with the next hourly run.
 */
export function calendarLine(
  row: Pick<CalendarStepRow, 'status' | 'outcome' | 'sendClaimedAt' | 'sendAcceptedAt'>,
  now: Date = new Date(),
): OutreachCalendarLine {
  switch (row.status) {
    case 'PENDING':
      return 'PLANNED';
    case 'DRAFTED':
      return 'DRAFT_READY';
    case 'SENT':
      return row.sendAcceptedAt ? 'APP_SENT' : 'MARKED_SENT';
    case 'SENDING':
      return isAbandonedSend(row, now) ? 'SEND_UNCONFIRMED' : 'SENDING';
    case 'SEND_UNCONFIRMED':
      return 'SEND_UNCONFIRMED';
    case 'DONE':
      // Only the close step ends DONE, with NO_RESPONSE.
      return 'NO_RESPONSE';
    case 'CANCELLED':
      if (row.outcome === 'ACCEPTED') return 'ACCEPTED';
      if (row.outcome === 'DECLINED') return 'DECLINED';
      if (row.outcome === 'MISSED') return 'MISSED';
      return 'SUPERSEDED';
  }
}

/** The last day of the series (day 14 today), the day the series closes. */
function closeDay(): number {
  const last = OUTREACH_DAYS.at(-1);
  if (last === undefined) throw new Error('OUTREACH_DAYS is empty');
  return last;
}

/**
 * The calendar of each seat: its latest series (the series whose day-1 row was created last),
 * days in OUTREACH_DAYS order. A seat with no rows gets no calendar.
 *
 * `markable` and `draftable` follow the same visibility rule as the drafts list (visibleDraftedSteps):
 * a step of a seat that is no longer INVITED for that organisation offers no action.
 */
export function buildOutreachCalendars(
  rows: readonly CalendarStepRow[],
  seats: readonly DraftSeat[],
  now: Date = new Date(),
): Record<string, OutreachCalendar> {
  const latestBySeat = new Map<string, string>();
  const createdAtBySeries = new Map<string, number>();
  for (const row of rows) {
    const prev = createdAtBySeries.get(row.seriesId);
    if (prev === undefined || row.createdAt.getTime() > prev) createdAtBySeries.set(row.seriesId, row.createdAt.getTime());
  }
  for (const row of rows) {
    const current = latestBySeat.get(row.seatId);
    if (!current || (createdAtBySeries.get(row.seriesId) ?? 0) > (createdAtBySeries.get(current) ?? 0)) {
      latestBySeat.set(row.seatId, row.seriesId);
    }
  }

  // NG-538: the same series rule as the drafts list (closedSeriesIds), so a closed series is never markable.
  const closed = closedSeriesIds(rows);
  const visibleIds = new Set(visibleDraftedSteps(rows, seats, closed).map((s) => s.id));

  const out: Record<string, OutreachCalendar> = {};
  for (const [seatId, seriesId] of latestBySeat) {
    const days: OutreachCalendarDay[] = [];
    for (const day of OUTREACH_DAYS) {
      const row = rows.find((r) => r.seatId === seatId && r.seriesId === seriesId && r.day === day);
      if (!row) continue;
      const line = calendarLine(row, now);
      days.push({
        stepId: row.id,
        day,
        kind: outreachStepKind(day),
        dueAt: row.dueAt.toISOString(),
        line,
        markable: (line === 'DRAFT_READY' || line === 'SEND_UNCONFIRMED') && visibleIds.has(row.id),
        draftable: row.status === 'SEND_UNCONFIRMED' && visibleIds.has(row.id),
      });
    }
    out[seatId] = { seatId, seriesId, days, rule: { maxReminders: MAX_OUTREACH_REMINDERS, closeDay: closeDay() } };
  }
  return out;
}

/**
 * Every step of the given seats, all statuses. Tenant-scoped like loadDraftedOutreachSteps: the
 * caller runs it inside `withTenant`, and the WHERE names the tenant as well.
 */
export async function loadOutreachSeriesRows(
  tx: TenantTx,
  tenantId: string,
  seatIds: readonly string[],
): Promise<CalendarStepRow[]> {
  if (!isPresentId(tenantId)) throw new Error('loadOutreachSeriesRows: tenantId is required');
  const ids = seatIds.filter((id) => isPresentId(id));
  if (ids.length === 0) return [];
  return tx.outreachStep.findMany({
    where: { tenantId, seatId: { in: ids } },
    select: { id: true, seatId: true, seriesId: true, organizationId: true, day: true, dueAt: true, status: true, outcome: true, createdAt: true, sendClaimedAt: true, sendAcceptedAt: true },
    orderBy: [{ dueAt: 'asc' }, { day: 'asc' }],
  });
}
