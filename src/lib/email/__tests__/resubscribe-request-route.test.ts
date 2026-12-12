import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * NG-552 Ö-R1: a blocked and an unblocked address get the same work from the route: the same
 * database reads, the same helper calls, the same answer. The only difference is the mail itself,
 * which goes out only for a blocked address. `reportMailNotConfigured` runs after the answer is
 * built and is never awaited, so a slow report cannot make the blocked answer slower.
 * The database, SMTP and the system alert are replaced; the route code is real.
 */

const SECRET = 'unit-test-route-secret-at-least-32-chars';

const state = vi.hoisted(() => ({
  blocked: false,
  subjectKey: 'unit-test-subject-key-at-least-32-characters' as string | null,
  base: 'https://app.example.invalid' as string | null,
  smtpConfigured: true,
}));

const resubscribeBlocked = vi.hoisted(() => vi.fn(async (_email: string, _subject: string) => state.blocked));
const resubscribeIssuedAt = vi.hoisted(() => vi.fn(async () => 1_800_000_000_000));
const smtpSend = vi.hoisted(() => vi.fn(async (_message: unknown) => ({ messageId: 'm' })));
const smtpMailer = vi.hoisted(() => vi.fn(() => (state.smtpConfigured ? smtpSend : null)));
const reportMailNotConfigured = vi.hoisted(() => vi.fn(async (_caller: string, _reason?: string) => undefined));
const invitationMailBaseUrl = vi.hoisted(() => vi.fn(() => state.base));

vi.mock('@/lib/email/opt-out-store', () => ({ resubscribeBlocked, resubscribeIssuedAt }));
vi.mock('@/lib/email/mailer', () => ({ smtpMailer, reportMailNotConfigured }));
vi.mock('@/lib/email/invitation-mail-policy', () => ({ invitationMailBaseUrl }));
vi.mock('@/lib/email/resubscribe-request-mail', () => ({
  renderResubscribeRequestMail: (to: string, link: string) => ({ to, subject: 's', html: `<a href="${link}">l</a>` }),
}));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    emailOptOutSecret: () => SECRET,
    contactSubjectHashKey: () => state.subjectKey,
  };
});
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

const { POST } = await import('@/app/api/email/resubscribe-request/route');

let seq = 0;
function request(email: string): NextRequest {
  seq += 1;
  return new NextRequest('http://localhost/api/email/resubscribe-request', {
    method: 'POST',
    body: `email=${encodeURIComponent(email)}&locale=tr`,
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': `10.77.${Math.floor(seq / 250)}.${seq % 250}` },
  });
}

/** Every mock the route touches, by name, with its call count: the work done for one request. */
function workDone() {
  return {
    resubscribeBlocked: resubscribeBlocked.mock.calls.length,
    resubscribeIssuedAt: resubscribeIssuedAt.mock.calls.length,
    smtpMailer: smtpMailer.mock.calls.length,
    invitationMailBaseUrl: invitationMailBaseUrl.mock.calls.length,
    reportMailNotConfigured: reportMailNotConfigured.mock.calls.length,
  };
}

beforeEach(() => {
  state.blocked = false;
  state.subjectKey = 'unit-test-subject-key-at-least-32-characters';
  state.base = 'https://app.example.invalid';
  state.smtpConfigured = true;
  for (const m of [resubscribeBlocked, resubscribeIssuedAt, smtpSend, smtpMailer, reportMailNotConfigured, invitationMailBaseUrl]) m.mockClear();
});

describe('NG-552 Ö-R1: blocked and unblocked addresses do the same work', () => {
  it('the same helper calls, the same answer, and only a blocked address gets a mail', async () => {
    const address = 'blocked.person@example.invalid';
    const other = 'clean.person@example.invalid';

    state.blocked = true;
    const blockedRes = await POST(request(address));
    const blockedWork = workDone();
    const blockedMails = smtpSend.mock.calls.length;

    vi.clearAllMocks();
    state.blocked = false;
    const cleanRes = await POST(request(other));
    const cleanWork = workDone();
    const cleanMails = smtpSend.mock.calls.length;

    expect(blockedRes.status).toBe(cleanRes.status);
    expect(await blockedRes.json()).toEqual(await cleanRes.json());
    expect(blockedWork).toEqual(cleanWork);
    expect(blockedWork.resubscribeIssuedAt).toBe(1);
    expect(blockedMails).toBe(1);
    expect(cleanMails).toBe(0);
  });

  it('with SMTP not configured, the report runs once for both answers and does not hold the answer back', async () => {
    state.smtpConfigured = false;
    // A report that never settles: if the route awaited it, the POST below would never resolve.
    reportMailNotConfigured.mockImplementation(() => new Promise<undefined>(() => {}));

    state.blocked = true;
    const blockedRes = await POST(request('blocked2.person@example.invalid'));
    const blockedWork = workDone();

    vi.clearAllMocks();
    state.blocked = false;
    const cleanRes = await POST(request('clean2.person@example.invalid'));
    const cleanWork = workDone();

    expect(blockedRes.status).toBe(200);
    expect(cleanRes.status).toBe(200);
    expect(blockedWork).toEqual(cleanWork);
    expect(blockedWork.reportMailNotConfigured).toBe(1);
    expect(smtpSend).not.toHaveBeenCalled();
  });
});
