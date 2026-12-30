import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { internalError } from '@/lib/api-error';
import { readCapped } from '@/lib/csp-report';
import { invitationMailBaseUrl } from '@/lib/email/invitation-mail-policy';
import { verifyResubscribeToken } from '@/lib/email/opt-out';
import { liftOptOut } from '@/lib/email/opt-out-store';
import { takeResubscribeLift } from '@/lib/email/resubscribe-limit';
import { emailOptOutSecret } from '@/lib/env';
import { logger } from '@/lib/logger';

import { refuseForeignOrigin } from '@/lib/request-origin';
/**
 * NG-502 Ö-1 — the recipient lifts their own opt-out (patron K-591715 = C, "all paths").
 *
 * Like the opt-out route: GET changes nothing (scanners follow links), POST does the work. The
 * signed `r` token is the authority, so holding it only lets you lift that address's choice. A
 * token that is missing, forged, of the wrong kind or without the ContactBlock key is refused
 * before the body is read, and before the limiter is spent.
 *
 * NG-502 B-1: the confirmation page (src/app/[locale]/(public)/email-resubscribe) submits this
 * form from a browser. A browser (`Accept: text/html`) is sent to the result page, never shown
 * JSON; an API caller keeps the JSON answer.
 *
 * NG-543: the limit (20 a minute per address — the address HMAC the token carries, so every token
 * of one address shares it) is counted in the database (`RateLimitWindow`), so every
 * app process shares one budget and a restart does not reset it. Order: signature, body cap, form,
 * then the limit; only a request that passed all three spends it.
 */

/** `confirm=1&locale=tr`; nothing near this long. */
const MAX_BODY_BYTES = 1024;

const ResubscribeForm = z.object({
  confirm: z.literal('1'),
  locale: z.string().max(8).optional(),
});

function localeFrom(value: string | null | undefined): 'tr' | 'en' {
  return value?.toLowerCase().startsWith('en') ? 'en' : 'tr';
}

function wantsPage(req: NextRequest): boolean {
  return (req.headers.get('accept') ?? '').includes('text/html');
}

/** The result page a browser is sent to (303: the form POST becomes a GET of the page). */
function resultPage(req: NextRequest, locale: 'tr' | 'en', status: 'invalid' | 'busy' | 'done' | 'error'): NextResponse {
  return NextResponse.redirect(new URL(`/${locale}/email-resubscribe?status=${status}`, invitationMailBaseUrl() ?? req.nextUrl.origin), 303);
}

/** A refusal: the result page for a browser, the JSON code for an API caller. */
function refuse(req: NextRequest, locale: 'tr' | 'en', status: 'invalid' | 'busy'): NextResponse {
  if (wantsPage(req)) return resultPage(req, locale, status);
  if (status === 'busy') {
    return NextResponse.json({ error: 'too_many_requests', code: 'RESUBSCRIBE_RATE_LIMITED' }, { status: 429, headers: { 'Retry-After': '60' } });
  }
  return NextResponse.json({ error: 'invalid_request', code: 'INVALID_RESUBSCRIBE' }, { status: 400 });
}

function bodyTooLarge(): NextResponse {
  return NextResponse.json({ error: 'payload_too_large', code: 'RESUBSCRIBE_BODY_TOO_LARGE' }, { status: 413 });
}

export async function POST(req: NextRequest) {
  const foreignRefusal = refuseForeignOrigin(req);
  if (foreignRefusal) return foreignRefusal;
  // The page language of every answer; the form's `locale` replaces it once the body is read.
  let locale = localeFrom(req.headers.get('accept-language'));
  try {
    const secret = emailOptOutSecret();
    if (!secret) throw new Error('EMAIL_OPTOUT_SECRET and AUTH_SECRET are not set');
    const payload = verifyResubscribeToken(req.nextUrl.searchParams.get('t'), secret);
    if (!payload) return refuse(req, locale, 'invalid');

    const declared = Number(req.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return bodyTooLarge();

    const text = await readCapped(req.body, MAX_BODY_BYTES);
    if (text === null) return bodyTooLarge();
    const raw = Object.fromEntries(new URLSearchParams(text));
    locale = localeFrom(raw.locale ?? req.headers.get('accept-language'));
    const form = ResubscribeForm.safeParse(raw);
    if (!form.success) return refuse(req, locale, 'invalid');

    // Per address (the address HMAC in the token): one recipient's replays cannot spend another's budget.
    if (!(await takeResubscribeLift(payload.hash))) return refuse(req, locale, 'busy');

    // A superseded token (already used, or older than a later opt-out) is refused like a forged one.
    // `nothing` (no opt-out to lift) is still ok: the address is in the state the recipient asked for.
    if ((await liftOptOut(payload)) === 'stale') return refuse(req, locale, 'invalid');
    if (wantsPage(req)) return resultPage(req, locale, 'done');
    return NextResponse.json({ ok: true, code: 'RESUBSCRIBED' });
  } catch (error) {
    logger.error('email resubscribe failed', { error: error instanceof Error ? error.name : 'unknown' });
    // NG-556 Ö-3: a browser gets the result page like every other answer, never a JSON 500. Still
    // fail closed: nothing was lifted (the limit or the lift threw before or instead of the write).
    if (wantsPage(req)) return resultPage(req, locale, 'error');
    return internalError({ error: 'server' });
  }
}
