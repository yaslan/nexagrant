import type { OutreachOutcome, OutreachStepStatus } from '@prisma/client';
import type { TenantTx } from '@/lib/db';
import { isPresentId } from '@/lib/required-id';

/**
 * NG-422 (K2-3): the read side of the outreach calendar (`OutreachStep`, see outreach-schedule.ts).
 *
 * A due step becomes a DRAFTED row; nothing else in the app shows it, so a user never saw the
 * day-5 and day-10 reminders. The consortium screen reads them through this file. It only reads:
 * the writer stays outreach-schedule.ts, and nothing here sends mail or changes a status.
 */

/** One step as the consortium screen needs it. */
export interface DraftedOutreachStep {
  id: string;
  seatId: string;
  seriesId: string;
  organizationId: string;
  day: number;
  dueAt: Date;
  status: OutreachStepStatus;
}

/**
 * The DRAFTED steps of the given seats, earliest first. Tenant-scoped twice: the caller runs it
 * inside `withTenant(tenantId, …)` and the WHERE names the tenant too (RLS is the backstop).
 */
export async function loadDraftedOutreachSteps(
  tx: TenantTx,
  tenantId: string,
  seatIds: readonly string[],
): Promise<DraftedOutreachStep[]> {
  if (!isPresentId(tenantId)) {
    throw new Error('loadDraftedOutreachSteps: tenantId is required');
  }
  const ids = seatIds.filter((id) => isPresentId(id));
  if (ids.length === 0) return [];
  return tx.outreachStep.findMany({
    where: { tenantId, seatId: { in: ids }, status: 'DRAFTED' },
    select: { id: true, seatId: true, seriesId: true, organizationId: true, day: true, dueAt: true, status: true },
    orderBy: [{ dueAt: 'asc' }, { day: 'asc' }],
  });
}

/** One row of a series, as the closed-series rule reads it. */
export interface SeriesStepState {
  seriesId: string;
  status: OutreachStepStatus;
  outcome: OutreachOutcome | null;
}

/**
 * NG-538: the ONE rule for when a series is closed. A series is closed when the seat answered it
 * (a step cancelled as ACCEPTED, DECLINED or SUPERSEDED, see stopOutreachForSeat and
 * startOutreachSeries) or when its close step ended (DONE, NO_RESPONSE). A step cancelled as MISSED
 * does NOT close the series: the latest due reminder is still drafted, so the series stays open.
 */
export function closedSeriesIds(rows: readonly SeriesStepState[]): ReadonlySet<string> {
  const closed = new Set<string>();
  for (const row of rows) {
    const answered =
      row.status === 'CANCELLED' && (row.outcome === 'ACCEPTED' || row.outcome === 'DECLINED' || row.outcome === 'SUPERSEDED');
    if (answered || row.status === 'DONE') closed.add(row.seriesId);
  }
  return closed;
}

/**
 * Groups DRAFTED steps by seat. Only DRAFTED rows are kept, whatever the caller passed in, so a
 * PENDING, SENT or CANCELLED step can never show up as a draft. Order inside a seat is kept.
 */
export function groupDraftedStepsBySeat(
  steps: readonly DraftedOutreachStep[],
): Record<string, DraftedOutreachStep[]> {
  const bySeat: Record<string, DraftedOutreachStep[]> = {};
  for (const step of steps) {
    if (step.status !== 'DRAFTED') continue;
    (bySeat[step.seatId] ??= []).push(step);
  }
  return bySeat;
}

/** The seat fields the draft rule reads. */
export interface DraftSeat {
  id: string;
  status: string;
  organizationId: string | null;
}

/**
 * NG-422 (K1-1): the ONE rule for which DRAFTED steps the consortium screen shows. A draft is
 * shown only while its seat is still INVITED and the step was written for the organisation the
 * seat holds now. A declined seat, or a seat reassigned to another organisation, keeps its old
 * DRAFTED row (the cancel path does not touch it yet, see outreach-schedule.ts), so the screen
 * must not offer that mail. Steps whose seat is not in the given list are dropped too.
 *
 * NG-538: a step of a closed series (closedSeriesIds) is dropped as well. A declined seat that was
 * invited again to the same organisation is INVITED with the same organisation, so only the series
 * check hides the old series' draft.
 */
export function visibleDraftedSteps(
  steps: readonly DraftedOutreachStep[],
  seats: readonly DraftSeat[],
  closedSeries: ReadonlySet<string>,
): DraftedOutreachStep[] {
  const seatById = new Map(seats.map((s) => [s.id, s] as const));
  return steps.filter((step) => {
    const seat = seatById.get(step.seatId);
    if (!seat) return false;
    if (closedSeries.has(step.seriesId)) return false;
    return seat.status === 'INVITED' && step.organizationId === seat.organizationId;
  });
}
