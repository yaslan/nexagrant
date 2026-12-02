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
