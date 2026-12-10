import { withSystemScope, type SystemTx } from '@/lib/system-scope';
import { insertContactBlock } from './contact-block';
import { emailOptOutHash, legacyEmailOptOutHash, type OptOutPayload, type ResubscribePayload } from './opt-out';
import { emailOptOutSecret } from '@/lib/env';
import { requireActionId } from '@/lib/required-id';

/**
 * The record of who opted out (NG-42), in `AuditEvent`, with
 * `target` = the address hash. Never the address.
 *
 * An unsubscribe has `tenantId` NULL because it binds every tenant; a decline
 * carries the tenant it was given to. NULL-tenant rows are invisible to a
 * tenant session (prisma/rls.sql), so both directions go through the system
 * scope: the recipient has no account, and what is being looked up is that
 * data subject's own choice.
 *
 * `AuditEvent` until the outbox of DV-07 exists; no job deletes from it.
 * NG-502 Ö-1: a lift is a NEW row (`email.resubscribed`), never a delete. An opt-out
 * counts only if it was written after the newest lift of the same address.
 */

export const EMAIL_UNSUBSCRIBED = 'email.unsubscribed';
export const EMAIL_DECLINED = 'email.declined';
export const EMAIL_RESUBSCRIBED = 'email.resubscribed';

/**
 * NG-522: the advisory lock on an opt-out TARGET (the address HMAC, or the NG-42 SHA-256 of a
 * link issued before NG-502). claimFirstContact takes it for both targets of the recipient,
 * after its subject lock. Every opt-out write takes it too, so a decline (which carries no
 * subject) can no longer commit between a claim's read and its ledger row.
 *
 * Lock order, the same everywhere: subject lock (namespace 54), then target locks (namespace 55).
 * A writer that holds only a target lock never waits for a subject lock, so no cycle can form.
 */
export const OPT_OUT_TARGET_LOCK_NAMESPACE = 55;

export async function lockOptOutTarget(tx: SystemTx, target: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${target}, ${OPT_OUT_TARGET_LOCK_NAMESPACE}::bigint))`;
}

/**
 * NG-502 Ö-1: the time of the newest lift among `targets`, or `null` when the address was never
 * lifted. An opt-out written before it is void; one written after it is in force.
 */
async function liftedSince(tx: SystemTx, targets: string[]): Promise<Date | null> {
  const row = await tx.auditEvent.findFirst({
    where: { tenantId: null, type: EMAIL_RESUBSCRIBED, target: { in: targets } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  return row?.createdAt ?? null;
}

function afterLift(since: Date | null): { createdAt?: { gt: Date } } {
  return since ? { createdAt: { gt: since } } : {};
}

/**
 * Records the choice once. A second click, or the mail client's retry, adds nothing.
 * A click after a lift is recorded again: the lift has voided the earlier one.
 */
export async function recordOptOut(payload: OptOutPayload): Promise<void> {
  const unsubscribe = payload.kind === 'unsubscribe';
  const type = unsubscribe ? EMAIL_UNSUBSCRIBED : EMAIL_DECLINED;
  const tenantId = unsubscribe ? null : payload.tenantId;
  try {
    await withSystemScope('subject-scoped', 'email.opt-out.record', async (tx) => {
      // NG-97 Ö2: the same advisory lock as claimFirstContact (first-contact-store.ts, key
      // hashtextextended(subjectHash, 54)). An opt-out written while a claim for this person is
      // between its read and its ledger row would otherwise be missed by that claim. Only an
      // unsubscribe carries the subject HMAC (OptOutPayload.subject); a decline has no key here.
      if (payload.subject) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${payload.subject}, 54))`;
      // NG-522: the target lock covers the decline too (and an unsubscribe without a subject).
      await lockOptOutTarget(tx, payload.hash);
      const since = await liftedSince(tx, [payload.hash]);
      const existing = await tx.auditEvent.findFirst({
        where: { tenantId, type, target: payload.hash, ...afterLift(since) },
        select: { id: true },
      });
      // NG-54 (lawyer Q6): an unsubscribe that carries the HMAC also lands on the platform-wide
      // block list, in the same transaction. Idempotent on its own, so it runs before the early return:
      // a second click on a link whose first click predates NG-54 still adds the block.
      if (unsubscribe && payload.subject) await insertContactBlock(tx, payload.subject, 'opt-out-link');
      if (existing) return;
      // The clock is read here, under the lock: rows are ordered by commit order, and liftedSince
      // compares these times. A DB default (transaction start) could put a later write first.
      await tx.auditEvent.create({ data: { tenantId, type, target: payload.hash, data: { source: payload.source }, createdAt: new Date() } });
    });
  } catch (error) {
    // The organisation was deleted after the mail went out: there is no one
    // left to decline, and the recipient must not see an error for it.
    if ((error as { code?: unknown }).code === 'P2003') return;
    throw error;
  }
}

/**
 * NG-502 Ö-1 (patron K-591715 = C, "all paths"): the recipient lifts their own opt-out. In one
 * locked transaction, in the lock order above: the ContactBlock row goes (the block list, every
 * tenant), and an `email.resubscribed` row is written for each target of the address. Nothing is
 * deleted from AuditEvent: the earlier opt-out rows stay, and {@link optedOutIn} reads them as void.
 */
export async function liftOptOut(payload: ResubscribePayload): Promise<void> {
  await withSystemScope('subject-scoped', 'email.opt-out.resubscribe', async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${payload.subject}, 54))`;
    for (const target of [payload.hash, payload.legacyHash]) await lockOptOutTarget(tx, target);
    await tx.contactBlock.deleteMany({ where: { subjectHash: requireActionId(payload.subject, 'subjectHash') } });
    const at = new Date();
    for (const target of [payload.hash, payload.legacyHash]) {
      await tx.auditEvent.create({ data: { tenantId: null, type: EMAIL_RESUBSCRIBED, target, data: { source: 'self-service' }, createdAt: at } });
    }
  });
}

/**
 * The opt-out lookup on a transaction the caller already holds (inside its system scope). Lets
 * the NG-54 claim read the opt-out under its advisory lock (NG-97 review B5).
 *
 * Reads both targets (NG-502 Ö-3): the HMAC an opt-out gets now, and the NG-42
 * SHA-256 of opt-outs recorded before it. An opt-out older than the address's
 * newest lift (NG-502 Ö-1) does not count. Without the secret the HMAC cannot be
 * computed, so the answer is "opted out" (fail closed): a mail that cannot be
 * checked is not sent. A failed read throws, and the caller sends nothing.
 */
export async function optedOutIn(tx: SystemTx, email: string, tenantId: string): Promise<boolean> {
  const secret = emailOptOutSecret();
  if (!secret) return true;
  const targets = [emailOptOutHash(email, secret), legacyEmailOptOutHash(email)];
  const after = afterLift(await liftedSince(tx, targets));
  const row = await tx.auditEvent.findFirst({
    where: {
      OR: [
        { tenantId: null, type: EMAIL_UNSUBSCRIBED, target: { in: targets }, ...after },
        { tenantId, type: EMAIL_DECLINED, target: { in: targets }, ...after },
      ],
    },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Whether a first message to `email` on behalf of `tenantId` must not be sent (see {@link optedOutIn}).
 * Without the secret it answers before opening a transaction: unconfigured is "opted out" even
 * when the database is unreachable.
 */
export async function isEmailOptedOut(email: string, tenantId: string): Promise<boolean> {
  if (!emailOptOutSecret()) return true;
  return withSystemScope('subject-scoped', 'email.opt-out.check', (tx) => optedOutIn(tx, email, tenantId));
}
