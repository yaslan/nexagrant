import { logger } from '@/lib/logger';
import type { FirstContactCheck, FirstMessageField, FirstMessageFields } from './first-contact';
import { prepareFirstMessage } from './first-message';
import { mailFailureCode, type Mailer } from './mailer';

/**
 * NG-97 — the one path by which the app sends a first message to a candidate partner.
 *
 * Order of the checks (each one refuses before anything is sent):
 *   1. the feature switch (`first_message_send_enabled`, default OFF: a missing row is OFF);
 *   2. the mail transport exists (SMTP configured);
 *   3. NG-54 Q7: the five required parts + the opt-out, added once by `prepareFirstMessage`;
 *   4. NG-54 Q5/Q6 + NG-42: `claimFirstContact` (block list, opt-out records, cross-tenant cooldown);
 *   5. SMTP. Acceptance and refusal are both recorded. Delivery and opens cannot be measured here.
 *
 * The claim runs before SMTP on purpose: a send that then fails keeps the cooldown for other
 * tenants (the conservative side of lawyer Q5). The address is used for this call only; it
 * is never written to a row, an audit record or a log line. Only its HMAC is stored.
 *
 * Pure: every side effect (setting, claim, transport, audit) comes in through `deps`, so the
 * unit tests run without a database. The wiring is src/app/api/outreach/first-message/route.ts.
 */

export type FirstMessageRefusal =
  | 'disabled'
  | 'not-configured'
  | 'incomplete'
  | 'blocked'
  | 'wait'
  | 'smtp-refused';

export type FirstMessageSendResult =
  | { ok: true; messageId: string }
  | { ok: false; reason: 'incomplete'; missing: FirstMessageField[] }
  | { ok: false; reason: Exclude<FirstMessageRefusal, 'incomplete'>; code?: string };

export interface FirstMessageDraft {
  tenantId: string;
  /** The coordinator who looked at this exact draft and approved it. Recorded, never sent. */
  approvedByUserId: string;
  /** The candidate's address, bare or `Name <address>`. */
  recipient: string;
  subject: string;
  html: string;
  text?: string;
  fields: Omit<FirstMessageFields, 'optOutUrl'>;
}

export interface FirstMessageSendOptions {
  /** Public base URL for the opt-out links (NEXT_PUBLIC_APP_URL). */
  baseUrl: string;
  /** Secret that signs the opt-out tokens (EMAIL_OPTOUT_SECRET, falling back to AUTH_SECRET). */
  secret: string;
  /** CONTACT_SUBJECT_HASH_KEY, or null. Without it the claim fails closed. */
  subjectHashKey: string | null;
}

export interface FirstMessageSendDeps {
  /** The PlatformSetting `first_message_send_enabled`. Must be exactly `true` to send. */
  isEnabled(): Promise<boolean>;
  /** The Mailer from smtpMailer(), or null when SMTP is not configured. */
  mailer: Mailer | null;
  /** NG-54 claimFirstContact, bound to this draft's tenant. */
  claim(input: { tenantId: string; email: string }): Promise<FirstContactCheck>;
  /** Writes one audit row. `target` is the HMAC of the address, never the address. */
  audit(event: {
    tenantId: string;
    type: 'outreach.first_message.accepted' | 'outreach.first_message.refused';
    target: string | null;
    data: Record<string, string | number | boolean | null>;
  }): Promise<void>;
  /** The HMAC of the address (contactSubjectHash) for `target`, or null without a key. */
  subjectHash(recipient: string): string | null;
}

const REFUSED_TYPE = 'outreach.first_message.refused' as const;
const ACCEPTED_TYPE = 'outreach.first_message.accepted' as const;

/**
 * Records a refusal without letting a failed audit write change the answer (NG-97 Ö3): the
 * refusal is what the coordinator is told, and a 500 would hide it. The log keeps the error
 * class only, the same rule as the accepted path below.
 */
async function recordRefusal(deps: FirstMessageSendDeps, event: Parameters<FirstMessageSendDeps['audit']>[0]): Promise<void> {
  try {
    await deps.audit(event);
  } catch (error) {
    logger.error('[outreach][first-message] refused audit failed', undefined, {
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}

export async function sendFirstMessage(
  draft: FirstMessageDraft,
  options: FirstMessageSendOptions,
  deps: FirstMessageSendDeps
): Promise<FirstMessageSendResult> {
  if (!(await deps.isEnabled())) return { ok: false, reason: 'disabled' };
  if (!deps.mailer) return { ok: false, reason: 'not-configured' };

  const prepared = prepareFirstMessage(
    { to: draft.recipient, subject: draft.subject, html: draft.html, ...(draft.text ? { text: draft.text } : {}) },
    draft.fields,
    { baseUrl: options.baseUrl, secret: options.secret, tenantId: draft.tenantId, subjectHashKey: options.subjectHashKey }
  );
  if (!prepared.ok) return { ok: false, reason: 'incomplete', missing: prepared.missing };

  const target = deps.subjectHash(draft.recipient);
  const check = await deps.claim({ tenantId: draft.tenantId, email: draft.recipient });
  if (!check.ok) {
    await recordRefusal(deps, { tenantId: draft.tenantId, type: REFUSED_TYPE, target, data: { reason: check.reason, approvedByUserId: draft.approvedByUserId } });
    return { ok: false, reason: check.reason };
  }

  // Only the SMTP call sits in this try. The mail was accepted the moment it returns, so an audit
  // failure after that must not turn a sent message into a "refused" record (NG-97 review B2).
  let messageId: string;
  try {
    const receipt = await deps.mailer(prepared.message);
    // Acceptance by the SMTP server, not delivery to a mailbox.
    messageId = receipt?.messageId ?? '';
  } catch (error) {
    const code = mailFailureCode(error) ?? 'unknown_error';
    await recordRefusal(deps, {
      tenantId: draft.tenantId,
      type: REFUSED_TYPE,
      target,
      data: { reason: 'smtp-refused', code, approvedByUserId: draft.approvedByUserId },
    });
    return { ok: false, reason: 'smtp-refused', code };
  }

  try {
    await deps.audit({
      tenantId: draft.tenantId,
      type: ACCEPTED_TYPE,
      target,
      data: { approvedByUserId: draft.approvedByUserId, smtpAccepted: true, messageId },
    });
  } catch (error) {
    // The message is out. Log the error class only: the audit payload holds the HMAC, and the
    // error text could carry anything the database returned.
    logger.error('[outreach][first-message] accepted audit failed', undefined, {
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
  return { ok: true, messageId };
}
