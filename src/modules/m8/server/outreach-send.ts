import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@/lib/db';
import { MailSendError } from '@/lib/email/mailer';
import { errorMessage } from '@/lib/errors';
import { isPresentId } from '@/lib/required-id';
import { closedSeriesIds } from './outreach-drafts';
import { lockSeriesSteps, seatOutcome } from './outreach-schedule';
import { SEND_CLAIM_LEASE_MS } from './outreach-send-lease';

/**
 * NG-577: sends outreach mail with no database transaction open.
 *
 * One step at a time: claim it (PENDING → SENDING with a random token) and commit, send, then write
 * the result. A lock is held only inside the two short transactions, so a slow mail server never
 * makes "Gönderdim", a decline or a confirmation wait, and a failure on one step never undoes the
 * record of a mail that already left.
 *
 * A step is mailed at most once by the app. When nobody can know whether the mail went out (timeout,
 * dropped connection, a worker that died in between) the step becomes SEND_UNCONFIRMED and a user
 * settles it; it is never sent again by itself (owner's decision on NG-577). SMTP offers no way to
 * ask, so exactly-once cannot be promised here. A step never goes back to PENDING (NG-564 Ö3).
 *
 * Times are the real clock, not the job's `tick`: a late run works with an old tick, and a claim
 * stamped with it would look abandoned at once.
 *
 * Lock order (NG-553): ConsortiumSeat, then the series' OutreachStep rows by ascending id.
 */

/** Longest wait for one send. The mail may still go out after it, so a timeout is "unknown". */
export const SEND_TIMEOUT_MS = 60_000;

/** Mails per tenant per run; the rest stays PENDING for the next run. */
export const MAX_SENDS_PER_RUN = 100;

/** Attempts to write one result before it is left to the sweep. */
const SETTLE_ATTEMPTS = 3;
const SETTLE_RETRY_MS = 200;

/** The app sent the mail itself (no actor), as opposed to `outreach.step.marked_sent`. */
export const OUTREACH_STEP_AUTO_SENT = 'outreach.step.auto_sent' as const;

export interface OutreachSendStep {
  id: string;
  seatId: string;
  organizationId: string;
  day: number;
}

/**
 * Sends one step; resolving means the mail server accepted it. Not wired in production: the seat
 * stores no recipient address (NG-53).
 */
export type OutreachSender = (step: OutreachSendStep) => Promise<void>;

export type OutreachSendResult = 'sent' | 'not_sent' | 'unconfirmed';

/** Failures that happen before the server can have taken the message. */
const NOT_SENT_CODES: ReadonlySet<string> = new Set(['EENVELOPE', 'EMESSAGE', 'EAUTH', 'ENOAUTH', 'EDNS']);

/**
 * `not_sent` only when the mail certainly did not go out: the server refused it (an SMTP reply to the
 * envelope or the message), refused the sign-in, or was never reached (DNS, connection refused).
 * Everything else, including any error this function does not know, is `unconfirmed`.
 */
export function classifySendFailure(error: unknown): 'not_sent' | 'unconfirmed' {
  if (!(error instanceof MailSendError)) return 'unconfirmed';
  return NOT_SENT_CODES.has(error.code) || error.systemCode === 'ECONNREFUSED' ? 'not_sent' : 'unconfirmed';
}

export type ClaimResult =
  | { outcome: 'claimed'; token: string; step: OutreachSendStep }
  /** The seat was answered after the plan: the series' pending steps are cancelled, nothing is sent. */
  | { outcome: 'cancelled'; count: number }
  /** Not ours to send: gone, closed, or taken by another run. */
  | { outcome: 'skipped' };

/** Claims one PENDING step for sending. The caller commits before it sends. */
export async function claimOutreachStep(
  tx: TenantTx,
  args: { tenantId: string; stepId: string; now: Date },
): Promise<ClaimResult> {
  const { tenantId, stepId, now } = args;
  if (!isPresentId(tenantId) || !isPresentId(stepId)) {
    throw new Error('claimOutreachStep: tenantId and stepId are required');
  }
  // Fields that never change after the step is created; its status is read after the locks.
  const step = await tx.outreachStep.findFirst({
    where: { id: stepId, tenantId },
    select: { id: true, seatId: true, seriesId: true, organizationId: true, day: true },
  });
  if (!step) return { outcome: 'skipped' };

  await tx.$queryRaw`SELECT "id" FROM "ConsortiumSeat" WHERE "tenantId" = ${tenantId} AND "id" = ${step.seatId} FOR UPDATE`;
  await lockSeriesSteps(tx, tenantId, [step.seriesId]);

  const seat = await tx.consortiumSeat.findFirst({
    where: { id: step.seatId, tenantId },
    select: { status: true, organizationId: true },
  });
  const answered = seatOutcome(seat, step.organizationId);
  if (answered !== null) {
    const { seriesId } = step;
    if (!isPresentId(seriesId)) return { outcome: 'skipped' };
    const r = await tx.outreachStep.updateMany({
      where: { tenantId, seriesId, status: 'PENDING' },
      data: { status: 'CANCELLED', outcome: answered, doneAt: now },
    });
    return { outcome: 'cancelled', count: r.count };
  }
  const seriesRows = await tx.outreachStep.findMany({
    where: { tenantId, seriesId: step.seriesId },
    select: { seriesId: true, status: true, outcome: true },
  });
  if (closedSeriesIds(seriesRows).has(step.seriesId)) return { outcome: 'skipped' };

  const token = randomUUID();
  const claimed = await tx.outreachStep.updateMany({
    where: { id: stepId, tenantId, status: 'PENDING' },
    data: { status: 'SENDING', sendClaimToken: token, sendClaimedAt: now },
  });
  if (claimed.count !== 1) return { outcome: 'skipped' };
  return {
    outcome: 'claimed',
    token,
    step: { id: step.id, seatId: step.seatId, organizationId: step.organizationId, day: step.day },
  };
}

/**
 * Writes the result of a claimed send; only the holder of `token` can. Returns whether the row moved.
 *
 * An accepted mail is also recorded on a step that was meanwhile given up (SEND_UNCONFIRMED) or taken
 * back to a draft: the mail did go out. A step the user already marked as sent stays as it is.
 */
export async function settleOutreachSend(
  tx: TenantTx,
  args: { tenantId: string; stepId: string; token: string; result: OutreachSendResult; now: Date },
): Promise<boolean> {
  const { tenantId, stepId, token, result, now } = args;
  if (!isPresentId(tenantId) || !isPresentId(stepId) || !isPresentId(token)) {
    throw new Error('settleOutreachSend: tenantId, stepId and token are required');
  }
  await tx.$queryRaw`SELECT "id" FROM "OutreachStep" WHERE "tenantId" = ${tenantId} AND "id" = ${stepId} FOR UPDATE`;
  const row = await tx.outreachStep.findFirst({
    where: { id: stepId, tenantId },
    select: { status: true, seatId: true, day: true },
  });
  if (!row) return false;
  const late = row.status === 'SEND_UNCONFIRMED' || row.status === 'DRAFTED';
  // NG-577 Ö3, deliberate: a late `not_sent` (the sweep already moved the row to SEND_UNCONFIRMED, or the
  // timeout did) is dropped, and the row stays unconfirmed for the user. Dropping it means no second send,
  // the safe direction; the cost is one unconfirmed line the user must settle by hand.
  if (row.status !== 'SENDING' && !(result === 'sent' && late)) return false;

  if (result !== 'sent') {
    const status = result === 'not_sent' ? ('DRAFTED' as const) : ('SEND_UNCONFIRMED' as const);
    const r = await tx.outreachStep.updateMany({
      where: { id: stepId, tenantId, sendClaimToken: token, status: 'SENDING' },
      data: { status, doneAt: now },
    });
    return r.count === 1;
  }
  const r = await tx.outreachStep.updateMany({
    where: { id: stepId, tenantId, sendClaimToken: token, status: { in: ['SENDING', 'SEND_UNCONFIRMED', 'DRAFTED'] } },
    data: { status: 'SENT', doneAt: now, sendAcceptedAt: now },
  });
  if (r.count !== 1) return false;
  // Same transaction as the status: no address and no text, as in the user's own mark (NG-539).
  await tx.auditEvent.create({
    data: {
      tenantId,
      actorId: null,
      type: OUTREACH_STEP_AUTO_SENT,
      target: stepId,
      createdAt: now,
      data: { from: row.status, to: 'SENT', seatId: row.seatId, day: row.day },
    },
  });
  return true;
}

/** Gives up claims whose worker is gone: SENDING for longer than the lease → SEND_UNCONFIRMED. */
export async function sweepAbandonedSends(tx: TenantTx, args: { tenantId: string; now: Date }): Promise<number> {
  const { tenantId, now } = args;
  if (!isPresentId(tenantId)) throw new Error('sweepAbandonedSends: tenantId is required');
  const before = new Date(now.getTime() - SEND_CLAIM_LEASE_MS);
  const abandoned = await tx.outreachStep.findMany({
    where: { tenantId, status: 'SENDING', sendClaimedAt: { lte: before } },
    select: { id: true },
  });
  const ids = abandoned.map((s) => s.id).filter(isPresentId);
  if (ids.length === 0) return 0;
  await tx.$queryRaw`SELECT "id" FROM "OutreachStep" WHERE "tenantId" = ${tenantId} AND "id" = ANY(${ids}::text[]) ORDER BY "id" FOR UPDATE`;
  // The same condition as the read: a claim made meanwhile is younger than `before`, so no other row fits.
  const r = await tx.outreachStep.updateMany({
    where: { tenantId, status: 'SENDING', sendClaimedAt: { lte: before } },
    data: { status: 'SEND_UNCONFIRMED', doneAt: now },
  });
  return r.count;
}

export interface OutreachSendCounts {
  sent: number;
  /** Certainly not sent: back to a draft the user can send. */
  drafted: number;
  cancelled: number;
  unconfirmed: number;
  /** Results that could not be written; the sweep turns them into SEND_UNCONFIRMED. */
  resultsLost: number;
  errors: string[];
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Sends the given PENDING steps of one tenant, in order, one at a time. `mayContinue` is asked before
 * every claim: a module switched off in the middle of a run stops the mail at once.
 */
export async function sendOutreachSteps(args: {
  tenantId: string;
  stepIds: readonly string[];
  send: OutreachSender;
  runTenant: <T>(tenantId: string, callback: (tx: TenantTx) => Promise<T>) => Promise<T>;
  mayContinue: () => Promise<boolean>;
  clock?: () => Date;
  timeoutMs?: number;
  maxSends?: number;
}): Promise<OutreachSendCounts> {
  const { tenantId, stepIds, send, runTenant, mayContinue } = args;
  const clock = args.clock ?? (() => new Date());
  const timeoutMs = args.timeoutMs ?? SEND_TIMEOUT_MS;
  const maxSends = args.maxSends ?? MAX_SENDS_PER_RUN;
  const counts: OutreachSendCounts = { sent: 0, drafted: 0, cancelled: 0, unconfirmed: 0, resultsLost: 0, errors: [] };

  /** True when the row moved, false when it was not ours any more, null when it could not be written. */
  const settle = async (stepId: string, token: string, result: OutreachSendResult): Promise<boolean | null> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await runTenant(tenantId, (tx) => settleOutreachSend(tx, { tenantId, stepId, token, result, now: clock() }));
      } catch (error) {
        if (attempt >= SETTLE_ATTEMPTS) {
          counts.errors.push(errorMessage(error));
          return null;
        }
        await sleep(SETTLE_RETRY_MS * attempt);
      }
    }
  };

  let attempted = 0;
  for (const stepId of stepIds) {
    if (attempted >= maxSends) break;
    let claim: ClaimResult;
    try {
      if (!(await mayContinue())) break;
      claim = await runTenant(tenantId, (tx) => claimOutreachStep(tx, { tenantId, stepId, now: clock() }));
    } catch (error) {
      // Nothing was sent for this step. The others do not depend on it.
      counts.errors.push(errorMessage(error));
      continue;
    }
    if (claim.outcome === 'cancelled') counts.cancelled += claim.count;
    if (claim.outcome !== 'claimed') continue;
    attempted++;

    const { token, step } = claim;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((r) => (timer = setTimeout(() => r('timeout'), timeoutMs)));
    // `async` so a sender that throws before its first await is a failed send, not a failed run.
    const sending = (async () => send(step))();
    const answer = await Promise.race([sending.then(() => 'sent' as const, classifySendFailure), timeout]);
    clearTimeout(timer);
    if (answer === 'timeout') {
      // The send was not cancelled. If it ends well later, the claim's holder still records it.
      void sending.then(
        async () => {
          if ((await settle(step.id, token, 'sent')) === null) console.error('[m8-outreach] a late send result could not be written');
        },
        () => {},
      );
    }
    const result: OutreachSendResult = answer === 'timeout' ? 'unconfirmed' : answer;
    const moved = await settle(step.id, token, result);
    if (moved === null) counts.resultsLost++;
    else if (moved && result === 'sent') counts.sent++;
    else if (moved && result === 'not_sent') counts.drafted++;
    else if (moved) counts.unconfirmed++;
  }
  return counts;
}
