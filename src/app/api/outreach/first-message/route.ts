import { NextResponse } from 'next/server';
import { internalError } from '@/lib/api-error';
import { can, asRole } from '@/lib/rbac';
import { withTenant } from '@/lib/db';
import { appBaseUrl } from '@/lib/app-url';
import { contactSubjectHashKey, emailOptOutSecret } from '@/lib/env';
import { contactSubjectHash } from '@/lib/email/first-contact';
import { claimFirstContact } from '@/lib/email/first-contact-store';
import { sendFirstMessage } from '@/lib/email/first-message-send';
import { FirstMessageBody } from '@/lib/email/first-message-request';
import { readFirstMessageSendEnabled } from '@/lib/email/first-message-send-setting';
import { smtpMailer } from '@/lib/email/mailer';
import { assertModuleWrite, ModuleAccessError } from '@/lib/modules/access';
import { requireTenantApi } from '@/lib/tenant';

import { refuseForeignOrigin } from '@/lib/request-origin';
/**
 * NG-97 — POST /api/outreach/first-message: sends ONE approved first message to ONE candidate
 * partner. The coordinator's click on the exact draft is the approval (the body schema, in
 * first-message-request.ts, requires the literal `approved: true`). There is no batch form and
 * no list of recipients: one body, one address.
 *
 * The address is not stored. The audit rows carry only its HMAC (contactSubjectHash) and the
 * approving user's id. The response carries the SMTP message id and a reason code, never the
 * address and never the server's reply text (MailSendError keeps only the code).
 */

export async function POST(req: Request) {
  const foreignRefusal = refuseForeignOrigin(req);
  if (foreignRefusal) return foreignRefusal;
  const scope = await requireTenantApi({ write: true });
  if (!scope.ok) return scope.response;
  const { tenantId, userId, role } = scope.scope;

  // NG-97 review B1: the write gate alone lets any member mail a third party. Owner and admin only.
  if (!can(asRole(role), 'send_first_message')) {
    return NextResponse.json({ success: false, reason: 'forbidden_role' }, { status: 403 });
  }

  // NG-555 (Ö-5): this route mails a real partner, so the M1 module gate (state AND plan, and
  // read-only plans refused) runs before any body parsing, config check or send. The 403 follows this
  // route's own refusal shape: `success: false`, `reason` (the deny reason), `module` (the module id).
  try {
    await assertModuleWrite('M1');
  } catch (error) {
    if (error instanceof ModuleAccessError) {
      return NextResponse.json({ success: false, reason: error.reason, module: error.moduleId }, { status: 403 });
    }
    throw error;
  }

  const raw = await req.json().catch(() => null);
  const parsed = FirstMessageBody.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'invalid_body' }, { status: 400 });
  }
  const body = parsed.data;

  const subjectHashKey = contactSubjectHashKey();
  const secret = emailOptOutSecret();
  const baseUrl = appBaseUrl();
  if (!secret || !baseUrl) {
    return internalError({ success: false, reason: 'not-configured' }, { status: 503 });
  }

  try {
    const result = await sendFirstMessage(
      {
        tenantId,
        approvedByUserId: userId,
        recipient: body.recipient,
        subject: body.subject,
        html: body.html,
        ...(body.text ? { text: body.text } : {}),
        fields: body.fields,
      },
      { baseUrl, secret, subjectHashKey },
      {
        isEnabled: readFirstMessageSendEnabled,
        mailer: smtpMailer(),
        claim: (input) => claimFirstContact(input),
        subjectHash: (recipient) => (subjectHashKey ? contactSubjectHash(recipient, subjectHashKey) : null),
        audit: (event) =>
          withTenant(event.tenantId, (tx) =>
            tx.auditEvent.create({
              data: { tenantId: event.tenantId, actorId: userId, type: event.type, target: event.target, data: event.data },
            })
          ).then(() => undefined),
      }
    );

    if (result.ok) {
      return NextResponse.json({ success: true, messageId: result.messageId });
    }
    if (result.reason === 'incomplete') {
      return NextResponse.json({ success: false, reason: 'incomplete', missing: result.missing }, { status: 422 });
    }
    if (result.reason === 'not-configured') {
      return internalError({ success: false, reason: 'not-configured' }, { status: 503 });
    }
    if (result.reason === 'smtp-refused') {
      // The SMTP code only (e.g. smtp:EENVELOPE:550); the server's reply text never leaves here.
      return internalError({ success: false, reason: 'smtp-refused' }, { status: 502 });
    }
    if (result.reason === 'disabled') {
      return NextResponse.json({ success: false, reason: 'disabled' }, { status: 403 });
    }
    // blocked | wait: a conflict with the NG-54 rules, the answer says only "not now".
    return NextResponse.json({ success: false, reason: result.reason }, { status: 409 });
  } catch (error) {
    console.error('[outreach][first-message]', error instanceof Error ? error.name : 'unknown');
    return internalError({ success: false, error: 'İç Sunucu Hatası' });
  }
}
