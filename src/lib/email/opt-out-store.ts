import { withSystemScope } from '@/lib/system-scope';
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

/** Records the choice once. A second click, or the mail client's retry, adds nothing. */
export async function recordOptOut(payload: OptOutPayload): Promise<void> {
  const unsubscribe = payload.kind === 'unsubscribe';
  const type = unsubscribe ? EMAIL_UNSUBSCRIBED : EMAIL_DECLINED;
  const tenantId = unsubscribe ? null : payload.tenantId;
  try {
    await withSystemScope('subject-scoped', 'email.opt-out.record', async (tx) => {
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
 * Whether a first message to `email` on behalf of `tenantId` must not be sent.
 *
 * Reads both targets (NG-502 Ö-3): the HMAC an opt-out gets now, and the NG-42
 * SHA-256 of opt-outs recorded before it. Without the secret the HMAC cannot be
 * computed, so the answer is "opted out" (fail closed): a mail that cannot be
 * checked is not sent.
 */
export async function isEmailOptedOut(email: string, tenantId: string): Promise<boolean> {
  const secret = emailOptOutSecret();
  if (!secret) return true;
  const targets = [emailOptOutHash(email, secret), legacyEmailOptOutHash(email)];
  const row = await withSystemScope('subject-scoped', 'email.opt-out.check', (tx) =>
    tx.auditEvent.findFirst({
      where: {
        OR: [
          { tenantId: null, type: EMAIL_UNSUBSCRIBED, target: { in: targets } },
          { tenantId, type: EMAIL_DECLINED, target: { in: targets } },
        ],
      },
      select: { id: true },
    })
  );
  return row !== null;
}
