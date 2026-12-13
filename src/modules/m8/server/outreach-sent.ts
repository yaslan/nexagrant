import type { TenantTx } from '@/lib/db';
import { isPresentId } from '@/lib/required-id';
import { closedSeriesIds, visibleDraftedSteps } from './outreach-drafts';

/**
 * NG-19 (FE-3.3): the "Gönderdim" mark. The user copied a DRAFTED follow-up, sent it from their own
 * mail program (mailto, NG-512), and records it here. The app sends nothing.
 *
 * The write is DRAFTED → SENT on one row, conditional on DRAFTED and on the visibility rule of
 * visibleDraftedSteps (the seat is still INVITED for that organisation, and the series is not closed:
 * NG-538). A step of a closed series is not_markable and nothing is written. The scheduler acts only on
 * PENDING rows, so a marked step is never drafted or sent again, and the reminders of the series
 * keep their own due dates.
 *
 * SENT here means "the user confirms this mail went out"; the app's own send (NG-97) writes the same
 * status after it sends. The two are told apart by the audit trail of the send route, not by the row.
 *
 * NG-539: the mark is the only record that a first-contact mail went out, so it says who and when.
 * A mark writes one AuditEvent (`outreach.step.marked_sent`, actor = the user, target = the step) in
 * the same transaction as the status change, and only when the conditional write moved the row: a
 * refused or lost mark leaves no audit row, and a failed audit write rolls the status back.
 */

export type MarkOutreachSentResult = 'marked' | 'not_found' | 'not_markable';

export const OUTREACH_STEP_MARKED_SENT = 'outreach.step.marked_sent' as const;

export async function markOutreachStepSent(
  tx: TenantTx,
  args: { tenantId: string; stepId: string; actorId: string; now: Date },
): Promise<MarkOutreachSentResult> {
  const { tenantId, stepId, actorId, now } = args;
  if (!isPresentId(tenantId) || !isPresentId(stepId) || !isPresentId(actorId)) {
    throw new Error('markOutreachStepSent: tenantId, stepId and actorId are required');
  }
  const step = await tx.outreachStep.findFirst({
    where: { id: stepId, tenantId },
    // Only fields that never change after the step is created. Its status is read again after the
    // lock below (NG-553 B3), so the check never runs on a value read before another writer committed.
    select: { id: true, seatId: true, seriesId: true, organizationId: true, day: true, dueAt: true },
  });
  if (!step) return 'not_found';

  // NG-553: the seat and every row of the series are locked before they are read. A close that commits
  // while this mark runs has to wait for it, and this mark waits for a close that is still open; either
  // way the reads below see the committed state, so a closed series can never be marked SENT.
  // The seat lock alone is not enough: the m8-outreach-steps job closes a series (close and cancel
  // steps) without touching the seat, so the series rows are locked too. Order: seat, then the steps
  // by ascending id, as every other writer of the steps (outreach-schedule.ts).
  await tx.$queryRaw`SELECT "id" FROM "ConsortiumSeat" WHERE "tenantId" = ${tenantId} AND "id" = ${step.seatId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "OutreachStep" WHERE "tenantId" = ${tenantId} AND "seriesId" = ${step.seriesId} ORDER BY "id" FOR UPDATE`;

  const seat = await tx.consortiumSeat.findFirst({
    where: { id: step.seatId, tenantId },
    select: { id: true, status: true, organizationId: true },
  });
  // NG-538: the series state is read from the rows of the same series (the close and cancel steps).
  const seriesRows = await tx.outreachStep.findMany({
    where: { tenantId, seriesId: step.seriesId },
    select: { id: true, seriesId: true, status: true, outcome: true },
  });
  const current = seriesRows.find((r) => r.id === stepId);
  if (!current) return 'not_found';
  const closed = closedSeriesIds(seriesRows);
  const visible = seat !== null && visibleDraftedSteps([{ ...step, status: current.status }], [seat], closed).length === 1;
  if (current.status !== 'DRAFTED' || !visible) return 'not_markable';

  const result = await tx.outreachStep.updateMany({
    where: { id: stepId, tenantId, status: 'DRAFTED' },
    data: { status: 'SENT', doneAt: now },
  });
  if (result.count !== 1) return 'not_markable';
  await tx.auditEvent.create({
    data: {
      tenantId,
      actorId,
      type: OUTREACH_STEP_MARKED_SENT,
      target: stepId,
      createdAt: now,
      data: { from: 'DRAFTED', to: 'SENT', seatId: step.seatId, day: step.day },
    },
  });
  return 'marked';
}
