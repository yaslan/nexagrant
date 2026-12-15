// Lock order (NG-553): ConsortiumSeat first, then the series' OutreachStep rows by ascending id — every writer of steps follows it.
import { randomUUID } from 'node:crypto';
import { isPresentId } from '@/lib/required-id';
import type { OutreachOutcome, SeatStatus } from '@prisma/client';
import type { TenantTx } from '@/lib/db';

/**
 * NG-53 (BE-12, spec §6): the follow-up calendar of a consortium seat invitation.
 *
 * Inviting an organisation to a seat (`inviteSeatCandidate`) opens one series of four
 * `OutreachStep` rows in the same transaction: day 1 (the invitation itself), day 5 and day 10
 * (the two reminders, never more) and day 14 (the end of the series). Day 1 is the invitation
 * day, so step `d` is due `d - 1` days after the invite.
 *
 * The series stops when the organisation answers. "Answered" is read from the seat, the one
 * place every path writes to: CONFIRMED is an acceptance, DECLINED a refusal, another
 * organisation on the seat (or the seat taken back to OPEN/CANDIDATE) supersedes the invitation.
 * `confirmSeatAssignment` stops the series at once; the `m8-outreach-steps` job re-reads the seat
 * before every step, so a seat changed by any other path stops at the next run too.
 *
 * Nothing here sends mail. A due step becomes a draft (status DRAFTED, template `invite` or
 * `followup` of src/modules/m1/outreach.ts) unless automatic sending is switched on AND a sender
 * is wired; `OUTREACH_AUTO_SEND_ENABLED` is off by default and stays off until the lawyer's
 * approval (spec §6). The day-14 step sends nothing either way: it records the end of a series
 * nobody answered (outcome NO_RESPONSE).
 */

/** The days of one series, in order. Day 1 is the invitation day. */
export const OUTREACH_DAYS = [1, 5, 10, 14] as const;
export type OutreachDay = (typeof OUTREACH_DAYS)[number];

/** Reminders of one series: the days between the invitation and the close. Never more than this. */
export const MAX_OUTREACH_REMINDERS = 2;

const DAY_MS = 86_400_000;

export type OutreachStepKind = 'INVITE' | 'REMINDER' | 'CLOSE';

export function outreachStepKind(day: number): OutreachStepKind {
  if (day === OUTREACH_DAYS[0]) return 'INVITE';
  if (day === OUTREACH_DAYS[OUTREACH_DAYS.length - 1]) return 'CLOSE';
  return 'REMINDER';
}

/** The m1 outreach template a step's draft is written from. The close step has none. */
export function outreachTemplateFor(day: number): 'invite' | 'followup' | null {
  const kind = outreachStepKind(day);
  if (kind === 'INVITE') return 'invite';
  if (kind === 'REMINDER') return 'followup';
  return null;
}

export interface PlannedOutreachStep {
  day: OutreachDay;
  dueAt: Date;
}

/** The four steps of a series opened at `invitedAt` (UTC). */
export function buildOutreachSchedule(invitedAt: Date): PlannedOutreachStep[] {
  const steps = OUTREACH_DAYS.map((day) => ({ day, dueAt: new Date(invitedAt.getTime() + (day - 1) * DAY_MS) }));
  // The schedule is the cap: a series that held more reminders would break spec §6.
  if (steps.filter((s) => outreachStepKind(s.day) === 'REMINDER').length > MAX_OUTREACH_REMINDERS) {
    throw new Error('An outreach series holds at most two reminders.');
  }
  return steps;
}

/**
 * Why a series stops, read from the seat. `null` = the invitation still stands (the seat is
 * INVITED and names the organisation the series was opened for).
 */
export function seatOutcome(
  seat: { status: SeatStatus; organizationId: string | null } | null,
  organizationId: string,
): OutreachOutcome | null {
  if (!seat) return 'SUPERSEDED';
  if (seat.organizationId !== organizationId) return 'SUPERSEDED';
  if (seat.status === 'CONFIRMED') return 'ACCEPTED';
  if (seat.status === 'DECLINED') return 'DECLINED';
  if (seat.status === 'INVITED') return null;
  return 'SUPERSEDED';
}

export interface DueOutreachStep {
  id: string;
  day: number;
}

export type OutreachStepAction =
  | { id: string; action: 'draft' | 'send' }
  | { id: string; action: 'close'; outcome: 'NO_RESPONSE' }
  | { id: string; action: 'cancel'; outcome: OutreachOutcome };

/**
 * What to do with the PENDING steps of one series that are due now.
 *
 * - The seat says the invitation was answered or superseded → every pending step of the series
 *   (due or not) is cancelled with that outcome; `pendingIds` are all of them.
 * - The close step is due → the series ends with NO_RESPONSE; reminders still pending are
 *   cancelled as MISSED (a worker that was down must not fire them after the series ended).
 * - Otherwise only the latest due step is acted on (draft, or send when automatic sending is on
 *   and a sender exists); earlier due ones are MISSED, so a late run never fires two reminders
 *   at once.
 */
export function planOutreachSeries(args: {
  due: readonly DueOutreachStep[];
  pendingIds: readonly string[];
  outcome: OutreachOutcome | null;
  autoSend: boolean;
}): OutreachStepAction[] {
  const { due, pendingIds, outcome, autoSend } = args;
  if (outcome !== null) return pendingIds.map((id) => ({ id, action: 'cancel' as const, outcome }));
  if (due.length === 0) return [];

  const ordered = [...due].sort((a, b) => a.day - b.day);
  const close = ordered.find((s) => outreachStepKind(s.day) === 'CLOSE');
  if (close) {
    const others = pendingIds.filter((id) => id !== close.id);
    return [
      ...others.map((id) => ({ id, action: 'cancel' as const, outcome: 'MISSED' as const })),
      { id: close.id, action: 'close', outcome: 'NO_RESPONSE' },
    ];
  }
  const latest = ordered[ordered.length - 1]!;
  return [
    ...ordered.slice(0, -1).map((s) => ({ id: s.id, action: 'cancel' as const, outcome: 'MISSED' as const })),
    { id: latest.id, action: autoSend ? 'send' : 'draft' },
  ];
}

/**
 * NG-553: locks every step of these series, by ascending id, before any of them is written. The
 * "Gönderdim" mark (outreach-sent.ts) locks a series the same way; a writer that took the rows in
 * another order (heap order, or the plan's cancel-then-close order) could hold one row the mark
 * waits for while it waits for one the mark holds, and Postgres would kill one of them (40P01).
 *
 * Assumptions the writers rely on (NG-564 Ö3): a series never gains a PENDING row after it opened
 * (`startOutreachSeries` creates the whole schedule in one `createMany`, and a re-invite opens a new
 * series, never adds to an old one), and a step never goes back to PENDING once it left PENDING.
 * The lock above covers the rows that exist when it is taken; these two rules are what keep the set
 * of rows fixed for the rest of the transaction. Break either and the lock order needs a new review.
 */
async function lockSeriesSteps(tx: TenantTx, tenantId: string, seriesIds: readonly string[]): Promise<void> {
  if (seriesIds.length === 0) return;
  await tx.$queryRaw`SELECT "id" FROM "OutreachStep" WHERE "tenantId" = ${tenantId} AND "seriesId" = ANY(${[...seriesIds]}::text[]) ORDER BY "id" FOR UPDATE`;
}

/** NG-553: the seat paths' half of the lock order: the seat's pending steps, by ascending id. */
async function lockPendingSeatSteps(tx: TenantTx, tenantId: string, seatId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "OutreachStep" WHERE "tenantId" = ${tenantId} AND "seatId" = ${seatId} AND "status" = 'PENDING' ORDER BY "id" FOR UPDATE`;
}

/**
 * Opens the series of an invitation that was just written. Runs in the invite's transaction,
 * after the seat UPDATE, so the seat row is locked: two invites of the same organisation queue on
 * it and the second one sees the first one's steps and opens nothing.
 *
 * - Pending steps of the seat for another organisation are cancelled as SUPERSEDED.
 * - A series still pending for this organisation is kept (a second click is not a second
 *   invitation, and must not add reminders).
 *
 * Returns the id of the series opened, or null when one was already running.
 */
export async function startOutreachSeries(
  tx: TenantTx,
  args: { tenantId: string; seatId: string; organizationId: string; now: Date },
): Promise<string | null> {
  const { tenantId, seatId, organizationId, now } = args;
  // An empty id would drop its filter from the updateMany below (where-guard, TASK-MUN2KUHP1BP18).
  if (!isPresentId(tenantId) || !isPresentId(seatId) || !isPresentId(organizationId)) {
    throw new Error('startOutreachSeries: tenantId, seatId and organizationId are required');
  }
  await lockPendingSeatSteps(tx, tenantId, seatId);
  await tx.outreachStep.updateMany({
    where: { tenantId, seatId, status: 'PENDING', organizationId: { not: organizationId } },
    data: { status: 'CANCELLED', outcome: 'SUPERSEDED', doneAt: now },
  });
  const running = await tx.outreachStep.findFirst({
    where: { tenantId, seatId, organizationId, status: 'PENDING' },
    select: { id: true },
  });
  if (running) return null;

  const seriesId = randomUUID();
  await tx.outreachStep.createMany({
    data: buildOutreachSchedule(now).map((s) => ({
      tenantId,
      seatId,
      organizationId,
      seriesId,
      day: s.day,
      dueAt: s.dueAt,
    })),
  });
  return seriesId;
}

/** Cancels every pending step of the seat (the organisation answered). Returns the count. */
export async function stopOutreachForSeat(
  tx: TenantTx,
  args: { tenantId: string; seatId: string; outcome: OutreachOutcome; now: Date },
): Promise<number> {
  const { tenantId, seatId, outcome, now } = args;
  if (!isPresentId(tenantId) || !isPresentId(seatId)) {
    throw new Error('stopOutreachForSeat: tenantId and seatId are required');
  }
  await lockPendingSeatSteps(tx, tenantId, seatId);
  const result = await tx.outreachStep.updateMany({
    where: { tenantId, seatId, status: 'PENDING' },
    data: { status: 'CANCELLED', outcome, doneAt: now },
  });
  return result.count;
}

/** Sends one step. Not wired in production: the seat stores no recipient address (NG-53). */
export type OutreachSender = (step: { id: string; seatId: string; organizationId: string; day: number }) => Promise<void>;

export interface OutreachRunCounts {
  drafted: number;
  sent: number;
  closed: number;
  cancelled: number;
}

/** Series per tenant per run (all their due steps are read with them); the next run takes the rest. */
export const OUTREACH_SERIES_PAGE = 500;

/**
 * Works one tenant's due steps (called by the `m8-outreach-steps` job inside `withTenant`).
 * Every write is conditional on `status: 'PENDING'`, so a rerun or an overlapping run writes
 * nothing twice. `autoSend` without a `send` drafts: switching the flag on alone sends nothing.
 */
export async function runTenantOutreachSteps(
  tx: TenantTx,
  args: { tenantId: string; now: Date; autoSend: boolean; send?: OutreachSender; pageSize?: number },
): Promise<OutreachRunCounts> {
  const { tenantId, now, send } = args;
  const pageSize = args.pageSize ?? OUTREACH_SERIES_PAGE;
  if (!isPresentId(tenantId)) throw new Error('runTenantOutreachSteps: tenantId is required');
  const autoSend = args.autoSend && send !== undefined;
  const counts: OutreachRunCounts = { drafted: 0, sent: 0, closed: 0, cancelled: 0 };

  // The page is cut by SERIES, not by step: a `take` over steps could end between two due steps
  // of one series and the run would plan (and draft) them in two different runs.
  const dueSeries = await tx.outreachStep.findMany({
    where: { tenantId, status: 'PENDING', dueAt: { lte: now } },
    select: { seriesId: true },
    distinct: ['seriesId'],
    orderBy: { dueAt: 'asc' },
    take: pageSize,
  });
  if (dueSeries.length === 0) return counts;
  const pageSeriesIds = dueSeries.map((s) => s.seriesId);

  const due = await tx.outreachStep.findMany({
    where: { tenantId, status: 'PENDING', dueAt: { lte: now }, seriesId: { in: pageSeriesIds } },
    select: { id: true, seriesId: true, seatId: true, organizationId: true, day: true },
    orderBy: { dueAt: 'asc' },
  });

  const seriesIds = [...new Set(due.map((s) => s.seriesId))];
  const seatIds = [...new Set(due.map((s) => s.seatId))];
  // NG-553: the whole page in one statement, so the run takes its step locks by ascending id across
  // series too (a seat path can span two series of one seat). The pending rows and the seats are read
  // after the lock; every write below stays conditional on PENDING.
  await lockSeriesSteps(tx, tenantId, seriesIds);
  const [pending, seats] = await Promise.all([
    tx.outreachStep.findMany({
      where: { tenantId, status: 'PENDING', seriesId: { in: seriesIds } },
      select: { id: true, seriesId: true },
      orderBy: { id: 'asc' },
    }),
    tx.consortiumSeat.findMany({
      where: { tenantId, id: { in: seatIds } },
      select: { id: true, status: true, organizationId: true },
    }),
  ]);
  const seatById = new Map(seats.map((s) => [s.id, s]));

  for (const seriesId of seriesIds) {
    const steps = due.filter((s) => s.seriesId === seriesId);
    const first = steps[0]!;
    const plan = planOutreachSeries({
      due: steps,
      pendingIds: pending.filter((p) => p.seriesId === seriesId).map((p) => p.id),
      outcome: seatOutcome(seatById.get(first.seatId) ?? null, first.organizationId),
      autoSend,
    });
    for (const step of plan) {
      if (!isPresentId(step.id)) continue;
      const where = { id: step.id, tenantId, status: 'PENDING' as const };
      if (step.action === 'cancel') {
        const r = await tx.outreachStep.updateMany({ where, data: { status: 'CANCELLED', outcome: step.outcome, doneAt: now } });
        counts.cancelled += r.count;
      } else if (step.action === 'close') {
        const r = await tx.outreachStep.updateMany({ where, data: { status: 'DONE', outcome: 'NO_RESPONSE', doneAt: now } });
        counts.closed += r.count;
      } else if (step.action === 'send' && send) {
        const row = steps.find((s) => s.id === step.id)!;
        // Claim first, then send: a send that throws rolls the claim back with the transaction.
        const r = await tx.outreachStep.updateMany({ where, data: { status: 'SENT', doneAt: now } });
        if (r.count > 0) {
          await send({ id: row.id, seatId: row.seatId, organizationId: row.organizationId, day: row.day });
          counts.sent += 1;
        }
      } else {
        const r = await tx.outreachStep.updateMany({ where, data: { status: 'DRAFTED', doneAt: now } });
        counts.drafted += r.count;
      }
    }
  }
  return counts;
}
