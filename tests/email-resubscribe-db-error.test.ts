import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * NG-556 Ö-3 (NG-543 review crw5) — when the database fails during the lift POST, a browser
 * (`Accept: text/html`) is sent to the result page with `status=error` (303), like every other
 * answer of this route, instead of a raw JSON 500. An API caller keeps the JSON 500. Either way
 * the route stays fail-closed: the lift is not called when the limit could not be counted.
 */

const SECRET = 'unit-test-secret-at-least-thirty-two-chars';
const SUBJECT_KEY = 'unit-subject-key-at-least-32-characters-long';

const takeResubscribeLift = vi.fn();
const liftOptOut = vi.fn();
vi.mock('@/lib/email/resubscribe-limit', () => ({ takeResubscribeLift }));
vi.mock('@/lib/email/opt-out-store', () => ({ liftOptOut }));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  const override: Record<string, unknown> = { NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://app.example.invalid' };
  return {
    ...actual,
    emailOptOutSecret: () => SECRET,
    contactSubjectHashKey: () => SUBJECT_KEY,
    env: new Proxy(actual.env, { get: (t, k) => (typeof k === 'string' && k in override ? override[k] : Reflect.get(t, k)) }),
  };
});

const { POST } = await import('@/app/api/email/resubscribe/route');
const { NextRequest } = await import('next/server');
const { contactSubjectHash } = await import('@/lib/email/first-contact');
const { resubscribePayloadFor, signResubscribeToken } = await import('@/lib/email/opt-out');

const email = 'ng556-o3@example.invalid';
const token = signResubscribeToken(resubscribePayloadFor(email, contactSubjectHash(email, SUBJECT_KEY), SECRET), SECRET);

function lift(accept: string, acceptLanguage = 'tr', body = 'confirm=1&locale=en') {
  return POST(
    new NextRequest(`http://localhost/api/email/resubscribe?t=${encodeURIComponent(token)}`, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept, 'accept-language': acceptLanguage },
    })
  );
}

beforeEach(() => {
  takeResubscribeLift.mockReset();
  liftOptOut.mockReset();
});

describe('NG-556 Ö-3: a database failure in the lift POST', () => {
  it('sends a browser to the result page with status=error (303), not a JSON 500; nothing is lifted', async () => {
    takeResubscribeLift.mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }));
    const res = await lift('text/html,application/xhtml+xml', 'en-GB');
    console.log(`[NG-556 Ö-3] accept=text/html -> ${res.status} location=${res.headers.get('location')} liftCalled=${liftOptOut.mock.calls.length}`);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('https://app.example.invalid/en/email-resubscribe?status=error');
    expect(res.headers.get('content-type') ?? '').not.toContain('application/json');
    expect(liftOptOut).not.toHaveBeenCalled();
  });

  it('a failure of the lift write itself also lands on the result page, in the form language', async () => {
    takeResubscribeLift.mockResolvedValue(true);
    liftOptOut.mockRejectedValue(new Error('deadlock detected'));
    // The browser says English, the page form said Turkish: the form wins, as on every other answer.
    const res = await lift('text/html', 'en-GB', 'confirm=1&locale=tr');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('https://app.example.invalid/tr/email-resubscribe?status=error');
  });

  it('an API caller keeps the JSON 500 with no detail of the cause', async () => {
    takeResubscribeLift.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:5432'));
    const res = await lift('application/json');
    const body = await res.json();
    console.log(`[NG-556 Ö-3] accept=application/json -> ${res.status} ${JSON.stringify(body)} liftCalled=${liftOptOut.mock.calls.length}`);
    expect(res.status).toBe(500);
    expect(body).toEqual({ error: 'server' });
    expect(liftOptOut).not.toHaveBeenCalled();
  });
});
