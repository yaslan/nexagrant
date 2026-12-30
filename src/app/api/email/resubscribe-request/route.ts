import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { internalError } from '@/lib/api-error';
import { readCapped, ReportLimiter } from '@/lib/csp-report';
import { contactSubjectHash } from '@/lib/email/first-contact';
import { invitationMailBaseUrl } from '@/lib/email/invitation-mail-policy';
import { emailOptOutHash, legacyEmailOptOutHash, signResubscribeToken } from '@/lib/email/opt-out';
import { resubscribeBlocked, resubscribeIssuedAt } from '@/lib/email/opt-out-store';
import { reportMailNotConfigured, smtpMailer, type MailNotConfiguredReason } from '@/lib/email/mailer';
import { oncePerWindow } from '@/lib/email/once-per-window';
import { renderResubscribeRequestMail } from '@/lib/email/resubscribe-request-mail';
import { contactSubjectHashKey, emailOptOutSecret } from '@/lib/env';
import { clientIpFrom, ipBucket } from '@/lib/leads/public-lead';
import { logger } from '@/lib/logger';
import { refuseForeignOrigin } from '@/lib/request-origin';

/**
 * NG-502 B-1 (B) — the recipient asks, by address, for a link that lifts a block.
 *
 * The answer is the same whether the address is blocked or not: "if it is blocked, we sent a
 * link". Only a blocked address gets a mail, and the mail is sent without being awaited, so the
 * answer does not wait for SMTP. A mail that cannot go out is reported (reportMailNotConfigured),
 * never told to the requester.
 *
 * Limits (process-local, like csp-report): 20 a minute per client IP and 20 a minute per address,
 * counted BEFORE the block lookup, so a blocked and an unblocked address spend the same budget
 * and the limit does not reveal which is which. The address is never logged.
 */

/** `email=...&locale=tr`; nothing near this long. */
const MAX_BODY_BYTES = 1024;
const ipLimiter = new ReportLimiter();
const addressLimiter = new ReportLimiter();
const mailConfigReports = oncePerWindow(60_000);

const RequestForm = z.object({
  email: z.string().trim().min(3).max(254).email(),
  locale: z.string().max(8).optional(),
});

function localeFrom(value: string | null | undefined): 'tr' | 'en' {
  return value?.toLowerCase().startsWith('en') ? 'en' : 'tr';
}

function wantsPage(req: NextRequest): boolean {
  return (req.headers.get('accept') ?? '').includes('text/html');
}

function pageUrl(req: NextRequest, locale: 'tr' | 'en', query: string): URL {
  return new URL(`/${locale}/email-resubscribe-request?${query}`, invitationMailBaseUrl() ?? req.nextUrl.origin);
}

export async function POST(req: NextRequest) {
  // NG-659 B-4: a public form, but not a token-exempt route. Its own no-referrer form is
  // same-origin (Origin: null + Sec-Fetch-Site: same-origin) and passes; a cross-site form is refused.
  const foreignRefusal = refuseForeignOrigin(req);
  if (foreignRefusal) return foreignRefusal;
  try {
    const secret = emailOptOutSecret();
    if (!secret) throw new Error('EMAIL_OPTOUT_SECRET and AUTH_SECRET are not set');

    const declared = Number(req.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      return NextResponse.json({ error: 'payload_too_large', code: 'RESUBSCRIBE_REQUEST_BODY_TOO_LARGE' }, { status: 413 });
    }
    const text = await readCapped(req.body, MAX_BODY_BYTES);
    if (text === null) {
      return NextResponse.json({ error: 'payload_too_large', code: 'RESUBSCRIBE_REQUEST_BODY_TOO_LARGE' }, { status: 413 });
    }
    const raw = Object.fromEntries(new URLSearchParams(text));
    const locale = localeFrom(raw.locale ?? req.headers.get('accept-language'));
    const form = RequestForm.safeParse(raw);
    if (!form.success) {
      // A malformed address is answered as such: it reveals nothing about any block.
      if (wantsPage(req)) return NextResponse.redirect(pageUrl(req, locale, 'status=invalid'), 303);
      return NextResponse.json({ error: 'invalid_request', code: 'INVALID_EMAIL' }, { status: 400 });
    }

    const ip = clientIpFrom(req.headers);
    if (!ipLimiter.take(ip ? ipBucket(ip) : null)) {
      return NextResponse.json({ error: 'too_many_requests', code: 'RESUBSCRIBE_REQUEST_RATE_LIMITED' }, { status: 429, headers: { 'Retry-After': '60' } });
    }
    const address = form.data.email;
    const hash = emailOptOutHash(address, secret);
    if (!addressLimiter.take(`resubscribe-request:${hash}`)) {
      return NextResponse.json({ error: 'too_many_requests', code: 'RESUBSCRIBE_REQUEST_RATE_LIMITED' }, { status: 429, headers: { 'Retry-After': '60' } });
    }

    // NG-552 Ö-R1: a blocked and an unblocked address do the same work (the same reads, the same
    // signing, the same config checks, the same report); only a blocked address gets a mail.
    let notConfigured: MailNotConfiguredReason | null = null;
    const subjectKey = contactSubjectHashKey();
    if (subjectKey) {
      const subject = contactSubjectHash(address, subjectKey);
      const blocked = await resubscribeBlocked(address, subject);
      const issuedAt = await resubscribeIssuedAt();
      const base = invitationMailBaseUrl();
      const send = smtpMailer();
      const token = signResubscribeToken({ hash, legacyHash: legacyEmailOptOutHash(address), subject, issuedAt }, secret);
      const link = base ? `${base}/${locale}/email-resubscribe?t=${encodeURIComponent(token)}` : null;
      notConfigured = !base ? 'app_url' : !send ? 'smtp' : null;
      // NG-552 Ö-2: the mail is rendered for both addresses (the same CPU work); only a blocked one is sent.
      const mail = link && send ? renderResubscribeRequestMail(address, link) : null;
      if (blocked && mail && send) {
        // NG-561: the send starts only after the answer is returned (setImmediate), so a blocked
        // address does no send work before the answer; the send is not awaited and a failure is
        // logged, never answered. The Promise.resolve().then wraps a synchronous throw too.
        setImmediate(() => {
          void Promise.resolve()
            .then(() => send(mail))
            .catch((error: unknown) => {
              logger.error('resubscribe request mail failed', { error: error instanceof Error ? error.name : 'unknown' });
            });
        });
      }
    } else {
      // Without the key no lift can reach the block list (the lift refuses it), so no link is sent.
      logger.error('resubscribe request: CONTACT_SUBJECT_HASH_KEY is not set; no link sent');
    }

    const answer = wantsPage(req)
      ? NextResponse.redirect(pageUrl(req, locale, 'status=sent'), 303)
      : NextResponse.json({ ok: true, code: 'RESUBSCRIBE_REQUEST_ACCEPTED' });
    // NG-552 Ö-3: at most one report a minute per reason (a public endpoint must not write one per request).
    if (notConfigured && mailConfigReports.take(`resubscribe-request:${notConfigured}`)) {
      // After the answer is built, and not awaited: a slow report cannot make the answer slower.
      void reportMailNotConfigured('resubscribe-request', notConfigured).catch((error: unknown) => {
        logger.error('resubscribe request: mail-not-configured report failed', { error: error instanceof Error ? error.name : 'unknown' });
      });
    }
    return answer;
  } catch (error) {
    logger.error('email resubscribe request failed', { error: error instanceof Error ? error.name : 'unknown' });
    return internalError({ error: 'server' });
  }
}
