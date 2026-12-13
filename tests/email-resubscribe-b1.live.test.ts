import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, assertSystemScopeRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-502 B-1 — the two ways to lift a block, run for real against the database over `fabrika_app`
 * (NOBYPASSRLS, asserted): (A) the link on the opt-out result page, (B) a link requested by address.
 * Only the SMTP transport, the env, the system scope's client and SystemAlert are replaced.
 */

const SUITE = 'email-resubscribe-b1.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `rb1-${Date.now().toString(36)}`;
const SECRET = 'live-test-secret-at-least-thirty-two-chars';
const SUBJECT_KEY = 'live-subject-key-at-least-32-characters-long';
const BASE = 'https://app.example.invalid';

const state = vi.hoisted(() => ({
  rls: undefined as PrismaClient | undefined,
  /** fabrika_system: the sealed system scope opens only here (ADR-0013). */
  sys: undefined as PrismaClient | undefined,
  subjectKey: 'live-subject-key-at-least-32-characters-long' as string | null,
}));
const send = vi.hoisted(() =>
  vi.fn(async (_message: { to: string; subject: string; text?: string; html: string }) => ({ messageId: '<m1@example.invalid>' }))
);
const recordAlert = vi.hoisted(() => vi.fn(async () => ({ status: 'recorded', id: 'a1' })));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return { ...actual };
});
vi.mock('@/lib/system-scope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/system-scope')>();
  return {
    ...actual,
    withSystemScope: (p: Parameters<typeof actual.withSystemScope>[0], c: string, cb: Parameters<typeof actual.withSystemScope>[2]) =>
      // ADR-0013: a sealed scope is opened by fabrika_system only (the app role gets 42501).
      actual.withSystemScopeOn(state.sys!, p, c, cb),
  };
});
vi.mock('@/lib/email/mailer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/email/mailer')>();
  return { ...actual, smtpMailer: () => send };
});
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  const override: Record<string, unknown> = { NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: BASE };
  return {
    ...actual,
    emailOptOutSecret: () => SECRET,
    contactSubjectHashKey: () => state.subjectKey,
    env: new Proxy(actual.env, { get: (t, k) => (typeof k === 'string' && k in override ? override[k] : Reflect.get(t, k)) }),
  };
});
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert }));

const optOut = await import('@/app/api/email/opt-out/route');
const resubscribe = await import('@/app/api/email/resubscribe/route');
const requestRoute = await import('@/app/api/email/resubscribe-request/route');
const { NextRequest } = await import('next/server');
const { contactSubjectHash } = await import('@/lib/email/first-contact');
const { emailOptOutHash, legacyEmailOptOutHash, signOptOutToken, verifyResubscribeToken } = await import('@/lib/email/opt-out');
const { resubscribeBlocked, EMAIL_RESUBSCRIBED } = await import('@/lib/email/opt-out-store');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let seq = 0;
const fresh = () => `${RUN}-${++seq}@example.invalid`;
const subjectOf = (email: string) => contactSubjectHash(email, SUBJECT_KEY);

function optOutToken(email: string, kind: 'unsubscribe' | 'decline', tenant = 'tenant-unused') {
  return signOptOutToken(
    { kind, hash: emailOptOutHash(email, SECRET), source: 'first-message', tenantId: tenant, ...(kind === 'unsubscribe' ? { subject: subjectOf(email) } : {}) },
    SECRET
  );
}

/** The mail's link: the token after `email-resubscribe?t=`. */
function linkToken(html: string): string {
  const match = /email-resubscribe\?t=([A-Za-z0-9_.-]+)/.exec(html);
  if (!match?.[1]) throw new Error('no lift link in the mail');
  return match[1];
}

const confirmOptOut = (t: string) =>
  optOut.POST(new NextRequest(`http://localhost/api/email/opt-out?t=${encodeURIComponent(t)}`, {
    method: 'POST',
    body: 'confirm=1&locale=tr',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  }));

function lift(t: string, accept?: string) {
  return resubscribe.POST(
    new NextRequest(`http://localhost/api/email/resubscribe?t=${encodeURIComponent(t)}`, {
      method: 'POST',
      body: 'confirm=1&locale=tr',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(accept ? { accept } : {}) },
    })
  );
}

function request(email: string, opts: { accept?: string; ip?: string; body?: string } = {}) {
  return requestRoute.POST(
    new NextRequest('http://localhost/api/email/resubscribe-request', {
      method: 'POST',
      body: opts.body ?? `email=${encodeURIComponent(email)}&locale=tr`,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': opts.ip ?? `10.${seq % 250}.${Math.floor(Math.random() * 250)}.7`,
        ...(opts.accept ? { accept: opts.accept } : {}),
      },
    })
  );
}

const blockRows = (email: string) => admin!.contactBlock.count({ where: { subjectHash: subjectOf(email) } });

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:rls-role`.';
    return;
  }
  const { createDbClient: make } = await import('@/lib/db');
  state.rls = make(rlsUrl);
  const sysUrl = envValue('DATABASE_URL_SYSTEM');
  if (!sysUrl) {
    skipReason = 'DATABASE_URL_SYSTEM not set. Run `pnpm db:rls-role` (ADR-0013).';
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  state.sys = make(sysUrl);
  admin = make(ADMIN_URL);
  try {
    await state.rls.$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await assertRlsSubjectRole(state.rls, SUITE);
  await assertSystemScopeRole(state.sys, SUITE);
  ready = true;
});

beforeEach((ctx) => {
  if (!ready) ctx.skip(skipReason);
  send.mockClear();
  state.subjectKey = SUBJECT_KEY;
});

afterAll(async () => {
  if (admin) {
    const emails = Array.from({ length: seq }, (_, i) => `${RUN}-${i + 1}@example.invalid`);
    await admin.auditEvent.deleteMany({
      where: { target: { in: presentIds(emails.flatMap((e) => [emailOptOutHash(e, SECRET), legacyEmailOptOutHash(e)])) } },
    });
    await admin.contactBlock.deleteMany({ where: { subjectHash: { in: presentIds(emails.map(subjectOf)) } } });
  }
  await state.rls?.$disconnect();
  await state.sys?.$disconnect();
  await admin?.$disconnect();
});

describe('NG-502 B-1 (A): the lift link on the result page', () => {
  test('a confirmed unsubscribe redirects to a result page with a lift token; the lift clears the block for that address', async () => {
    const email = fresh();
    const res = await confirmOptOut(optOutToken(email, 'unsubscribe'));
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get('location') ?? '');
    expect(location.searchParams.get('status')).toBe('done');
    const r = location.searchParams.get('r');
    expect(r).toBeTruthy();
    expect(verifyResubscribeToken(r, SECRET)).not.toBeNull();
    expect(await blockRows(email)).toBe(1);
    expect(await resubscribeBlocked(email, subjectOf(email))).toBe(true);

    const back = await lift(r!, 'text/html');
    expect(back.status).toBe(303);
    expect(back.headers.get('location')).toContain('/tr/email-resubscribe?status=done');
    expect(await blockRows(email)).toBe(0);
    expect(await resubscribeBlocked(email, subjectOf(email))).toBe(false);
    expect(await admin!.auditEvent.count({ where: { type: EMAIL_RESUBSCRIBED, target: { in: [emailOptOutHash(email, SECRET), legacyEmailOptOutHash(email)] } } })).toBe(1);
  });

  test('the same lift token used a second time is refused (single use), and writes nothing', async () => {
    const email = fresh();
    const r = new URL((await confirmOptOut(optOutToken(email, 'unsubscribe'))).headers.get('location') ?? '').searchParams.get('r');
    expect((await lift(r!)).status).toBe(200);
    // A later opt-out makes the token's own lift stale too; a replay is refused before that.
    const again = await lift(r!);
    expect(again.status).toBe(400);
    expect(await admin!.auditEvent.count({ where: { type: EMAIL_RESUBSCRIBED, target: emailOptOutHash(email, SECRET) } })).toBe(1);
  });

  test('a decline result page carries no lift token (a decline has no block to lift)', async () => {
    const res = await confirmOptOut(optOutToken(fresh(), 'decline', '00000000-0000-0000-0000-000000000000'));
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get('location') ?? '');
    expect(location.searchParams.get('status')).toBe('done');
    expect(location.searchParams.get('r')).toBeNull();
  });
});

describe('NG-502 B-1 (B): a lift link requested by address', () => {
  test('a blocked address gets a mail with a working lift link; the answer is the same as for any address', async () => {
    const email = fresh();
    await confirmOptOut(optOutToken(email, 'unsubscribe'));
    const res = await request(email);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, code: 'RESUBSCRIBE_REQUEST_ACCEPTED' });

    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const message = send.mock.calls[0]?.[0];
    expect(message?.to).toBe(email);
    const token = linkToken(message?.html ?? '');
    expect(token).toBeTruthy();
    expect(message?.html).toContain(`${BASE}/tr/email-resubscribe?t=`);
    // The mail's link lifts the block, as the result-page link does.
    expect((await lift(token)).status).toBe(200);
    expect(await blockRows(email)).toBe(0);
  });

  test('an unblocked address gets the same answer and no mail', async () => {
    const blocked = fresh();
    const clean = fresh();
    await confirmOptOut(optOutToken(blocked, 'unsubscribe'));
    const a = await request(blocked, { ip: '10.9.9.1' });
    const b = await request(clean, { ip: '10.9.9.2' });
    expect(a.status).toBe(b.status);
    expect(await a.json()).toEqual(await b.json());
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(send.mock.calls.map((c) => c[0]?.to)).toEqual([blocked]);
  });

  test('without CONTACT_SUBJECT_HASH_KEY no link is sent, and the answer does not change', async () => {
    const email = fresh();
    await confirmOptOut(optOutToken(email, 'unsubscribe'));
    state.subjectKey = null;
    const res = await request(email, { ip: '10.9.8.1' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, code: 'RESUBSCRIBE_REQUEST_ACCEPTED' });
    await new Promise((r) => setTimeout(r, 50));
    expect(send).not.toHaveBeenCalled();
  });

  test('a malformed address is refused as such (JSON 400; a browser is sent back to the form)', async () => {
    const res = await request('not-an-address', { ip: '10.9.7.1' });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('INVALID_EMAIL');
    const page = await request('not-an-address', { ip: '10.9.7.2', accept: 'text/html' });
    expect(page.status).toBe(303);
    expect(page.headers.get('location')).toContain('/tr/email-resubscribe-request?status=invalid');
  });

  test('a browser POST is answered with a redirect to the sent page, not with JSON', async () => {
    const res = await request(fresh(), { accept: 'text/html', ip: '10.9.6.1' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('/tr/email-resubscribe-request?status=sent');
  });

  test('a body over 1 KB is refused with 413 before it is parsed', async () => {
    const res = await request(fresh(), { body: `email=${'a'.repeat(2000)}`, ip: '10.9.5.1' });
    expect(res.status).toBe(413);
  });

  test('the 21st request for one address in the window is limited (the count does not depend on the block)', async () => {
    const email = fresh();
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) statuses.push((await request(email, { ip: `10.8.${i}.1` })).status);
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});
