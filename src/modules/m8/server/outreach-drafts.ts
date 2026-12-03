import type { OutreachStepStatus } from '@prisma/client';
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
    select: { id: true, seatId: true, organizationId: true, day: true, dueAt: true, status: true },
    orderBy: [{ dueAt: 'asc' }, { day: 'asc' }],
  });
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
 */
export function visibleDraftedSteps(
  steps: readonly DraftedOutreachStep[],
  seats: readonly DraftSeat[],
): DraftedOutreachStep[] {
  const seatById = new Map(seats.map((s) => [s.id, s] as const));
  return steps.filter((step) => {
    const seat = seatById.get(step.seatId);
    if (!seat) return false;
    return seat.status === 'INVITED' && step.organizationId === seat.organizationId;
  });
}
