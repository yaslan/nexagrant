import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@/lib/logger';

/**
 * NG-552 Ö-R1: a blocked and an unblocked address get the same work from the route: the same
 * database reads, the same helper calls, the same mail rendering, the same answer. The only
 * difference is the send itself, which goes out only for a blocked address. `reportMailNotConfigured`
 * runs after the answer is built and is never awaited, and at most once a minute per reason
 * (NG-552 Ö-3). The database, SMTP and the system alert are replaced; the route code is real.
 *
 * Secrets are built at run time (a repeated 'x'), so no literal secret-looking value sits in the file.
 */

const SECRET = 'x'.repeat(40);
const SUBJECT_KEY = 'x'.repeat(40);
const T0 = 1_800_000_000_000;

const state = vi.hoisted(() => ({
  blocked: false,
  subjectKey: null as string | null,
  base: 'https://app.example.invalid' as string | null,
  smtpConfigured: true,
}));

const resubscribeBlocked = vi.hoisted(() => vi.fn(async (_email: string, _subject: string) => state.blocked));
const resubscribeIssuedAt = vi.hoisted(() => vi.fn(async () => 1_800_000_000_000));
const smtpSend = vi.hoisted(() => vi.fn(async (_message: unknown) => ({ messageId: 'm' })));
const smtpMailer = vi.hoisted(() => vi.fn(() => (state.smtpConfigured ? smtpSend : null)));
const reportMailNotConfigured = vi.hoisted(() => vi.fn(async (_caller: string, _reason?: string) => undefined));
const invitationMailBaseUrl = vi.hoisted(() => vi.fn(() => state.base));
const renderMail = vi.hoisted(() => vi.fn((to: string, link: string) => ({ to, subject: 's', html: `<a href="${link}">l</a>` })));

vi.mock('@/lib/email/opt-out-store', () => ({ resubscribeBlocked, resubscribeIssuedAt }));
vi.mock('@/lib/email/mailer', () => ({ smtpMailer, reportMailNotConfigured }));
vi.mock('@/lib/email/invitation-mail-policy', () => ({ invitationMailBaseUrl }));
vi.mock('@/lib/email/resubscribe-request-mail', () => ({ renderResubscribeRequestMail: renderMail }));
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
    renderMail: renderMail.mock.calls.length,
    reportMailNotConfigured: reportMailNotConfigured.mock.calls.length,
  };
}

/** Lets the deferred work (NG-561: a setImmediate after the answer) run. */
function flushAfterAnswer(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  state.blocked = false;
  state.subjectKey = SUBJECT_KEY;
  state.base = 'https://app.example.invalid';
  state.smtpConfigured = true;
  reportMailNotConfigured.mockImplementation(async () => undefined);
  for (const m of [resubscribeBlocked, resubscribeIssuedAt, smtpSend, smtpMailer, reportMailNotConfigured, invitationMailBaseUrl, renderMail]) m.mockClear();
});

describe('NG-552 Ö-R1: blocked and unblocked addresses do the same work', () => {
  it('the same helper calls and the same mail rendering; the same answer; only a blocked address gets a mail', async () => {
    const address = 'blocked.person@example.invalid';
    const other = 'clean.person@example.invalid';

    state.blocked = true;
    const blockedRes = await POST(request(address));
    const blockedWork = workDone();
    await flushAfterAnswer();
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
    expect(blockedWork.renderMail).toBe(1);
    expect(blockedMails).toBe(1);
    expect(cleanMails).toBe(0);
  });
});

describe('NG-552 Ö-3: the mail-not-configured report is at most once a minute per reason', () => {
  it('blocked and unblocked share one report in the window, never hold the answer back, and report again after a minute', async () => {
    state.smtpConfigured = false;
    // A report that never settles: if the route awaited it, the POST below would never resolve.
    reportMailNotConfigured.mockImplementation(() => new Promise<undefined>(() => {}));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(T0);
    try {
      state.blocked = true;
      const blockedRes = await POST(request('blocked2.person@example.invalid'));
      const blockedReports = reportMailNotConfigured.mock.calls.length;

      state.blocked = false;
      const cleanRes = await POST(request('clean2.person@example.invalid'));
      const cleanReports = reportMailNotConfigured.mock.calls.length - blockedReports;

      expect(blockedRes.status).toBe(200);
      expect(cleanRes.status).toBe(200);
      expect(blockedReports).toBe(1);
      expect(cleanReports).toBe(0);
      expect(smtpSend).not.toHaveBeenCalled();

      clock.mockReturnValue(T0 + 60_000);
      const laterRes = await POST(request('clean3.person@example.invalid'));
      expect(laterRes.status).toBe(200);
      expect(reportMailNotConfigured.mock.calls.length).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('NG-561: the blocked send starts only after the answer', () => {
  it('a blocked and an unblocked address send nothing before the answer; the blocked mail goes out after it', async () => {
    // Mutation check: if the route sends synchronously again, `sentAtAnswer` is 1 for the blocked
    // address and this test fails.
    state.blocked = true;
    const blockedRes = await POST(request('timing1.blocked@example.invalid'));
    const blockedSentAtAnswer = smtpSend.mock.calls.length;
    await flushAfterAnswer();
    const blockedSentAfter = smtpSend.mock.calls.length;

    state.blocked = false;
    const cleanRes = await POST(request('timing1.clean@example.invalid'));
    const cleanSentAtAnswer = smtpSend.mock.calls.length - blockedSentAfter;
    await flushAfterAnswer();

    expect(blockedSentAtAnswer).toBe(0);
    expect(cleanSentAtAnswer).toBe(0);
    expect(blockedSentAfter).toBe(1);
    expect(smtpSend.mock.calls.length - blockedSentAfter).toBe(0);
    expect(blockedRes.status).toBe(cleanRes.status);
    expect(await blockedRes.json()).toEqual(await cleanRes.json());
  });

  it('a failing send (rejected or thrown) is logged and does not change the answer', async () => {
    const ok = await (async () => {
      state.blocked = false;
      return POST(request('timing2.clean@example.invalid'));
    })();

    state.blocked = true;
    smtpSend.mockRejectedValueOnce(new Error('smtp down'));
    const rejected = await POST(request('timing2.rejected@example.invalid'));
    await flushAfterAnswer();

    smtpSend.mockImplementationOnce(() => {
      throw new Error('sync throw');
    });
    const thrown = await POST(request('timing2.thrown@example.invalid'));
    await flushAfterAnswer();

    const okBody = await ok.json();
    expect(rejected.status).toBe(ok.status);
    expect(thrown.status).toBe(ok.status);
    expect(await rejected.json()).toEqual(okBody);
    expect(await thrown.json()).toEqual(okBody);
    expect(logger.error).toHaveBeenCalledWith('resubscribe request mail failed', { error: 'Error' });
  });
});
