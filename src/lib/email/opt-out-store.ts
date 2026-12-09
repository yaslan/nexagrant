import { withSystemScope, type SystemTx } from '@/lib/system-scope';
import { insertContactBlock } from './contact-block';
import { emailOptOutHash, legacyEmailOptOutHash, type OptOutPayload } from './opt-out';
import { emailOptOutSecret } from '@/lib/env';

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
 */

export const EMAIL_UNSUBSCRIBED = 'email.unsubscribed';
export const EMAIL_DECLINED = 'email.declined';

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

/** Records the choice once. A second click, or the mail client's retry, adds nothing. */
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
      const existing = await tx.auditEvent.findFirst({
        where: { tenantId, type, target: payload.hash },
        select: { id: true },
      });
      // NG-54 (lawyer Q6): an unsubscribe that carries the HMAC also lands on the platform-wide
      // block list, in the same transaction. Idempotent on its own, so it runs before the early return:
      // a second click on a link whose first click predates NG-54 still adds the block.
      if (unsubscribe && payload.subject) await insertContactBlock(tx, payload.subject, 'opt-out-link');
      if (existing) return;
      await tx.auditEvent.create({ data: { tenantId, type, target: payload.hash, data: { source: payload.source } } });
    });
  } catch (error) {
    // The organisation was deleted after the mail went out: there is no one
    // left to decline, and the recipient must not see an error for it.
    if ((error as { code?: unknown }).code === 'P2003') return;
    throw error;
  }
}

/**
 * The opt-out lookup on a transaction the caller already holds (inside its system scope). Lets
 * the NG-54 claim read the opt-out under its advisory lock (NG-97 review B5).
 *
 * Reads both targets (NG-502 Ö-3): the HMAC an opt-out gets now, and the NG-42
 * SHA-256 of opt-outs recorded before it. Without the secret the HMAC cannot be
 * computed, so the answer is "opted out" (fail closed): a mail that cannot be
 * checked is not sent. A failed read throws, and the caller sends nothing.
 */
export async function optedOutIn(tx: SystemTx, email: string, tenantId: string): Promise<boolean> {
  const secret = emailOptOutSecret();
  if (!secret) return true;
  const targets = [emailOptOutHash(email, secret), legacyEmailOptOutHash(email)];
  const row = await tx.auditEvent.findFirst({
    where: {
      OR: [
        { tenantId: null, type: EMAIL_UNSUBSCRIBED, target: { in: targets } },
        { tenantId, type: EMAIL_DECLINED, target: { in: targets } },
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
