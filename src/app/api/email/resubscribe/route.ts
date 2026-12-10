import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { internalError } from '@/lib/api-error';
import { readCapped, ReportLimiter } from '@/lib/csp-report';
import { verifyResubscribeToken } from '@/lib/email/opt-out';
import { liftOptOut } from '@/lib/email/opt-out-store';
import { emailOptOutSecret } from '@/lib/env';
import { logger } from '@/lib/logger';

/**
 * NG-502 Ö-1 — the recipient lifts their own opt-out (patron K-591715 = C, "all paths").
 *
 * Like the opt-out route: GET changes nothing (scanners follow links), POST does the work. The
 * signed `r` token is the authority, so holding it only lets you lift that address's choice. A
 * token that is missing, forged, of the wrong kind or without the ContactBlock key is refused
 * before the body is read, and before the limiter is spent.
 */

/** `confirm=1&locale=tr`; nothing near this long. */
const MAX_BODY_BYTES = 1024;
const limiter = new ReportLimiter();

const ResubscribeForm = z.object({
  confirm: z.literal('1'),
  locale: z.string().max(8).optional(),
});

function invalidRequest(): NextResponse {
  return NextResponse.json({ error: 'invalid_request', code: 'INVALID_RESUBSCRIBE' }, { status: 400 });
}

function bodyTooLarge(): NextResponse {
  return NextResponse.json({ error: 'payload_too_large', code: 'RESUBSCRIBE_BODY_TOO_LARGE' }, { status: 413 });
}

export async function POST(req: NextRequest) {
  try {
    const secret = emailOptOutSecret();
    if (!secret) throw new Error('EMAIL_OPTOUT_SECRET and AUTH_SECRET are not set');
    const payload = verifyResubscribeToken(req.nextUrl.searchParams.get('t'), secret);
    if (!payload) return invalidRequest();

    const declared = Number(req.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return bodyTooLarge();

    const text = await readCapped(req.body, MAX_BODY_BYTES);
    if (text === null) return bodyTooLarge();
    const form = ResubscribeForm.safeParse(Object.fromEntries(new URLSearchParams(text)));
    if (!form.success) return invalidRequest();

    // Per token: one recipient's replays cannot spend another's budget.
    if (!limiter.take(`resubscribe:${payload.hash}`)) {
      return NextResponse.json({ error: 'too_many_requests', code: 'RESUBSCRIBE_RATE_LIMITED' }, { status: 429, headers: { 'Retry-After': '60' } });
    }

    // A superseded token (already used, or older than a later opt-out) is refused like a forged one.
    // `nothing` (no opt-out to lift) is still ok: the address is in the state the recipient asked for.
    if ((await liftOptOut(payload)) === 'stale') return invalidRequest();
    return NextResponse.json({ ok: true, code: 'RESUBSCRIBED' });
  } catch (error) {
    logger.error('email resubscribe failed', { error: error instanceof Error ? error.name : 'unknown' });
    return internalError({ error: 'server' });
  }
}
