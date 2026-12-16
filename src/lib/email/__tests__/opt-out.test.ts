import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import nodemailer from 'nodemailer';

import { sendMail, type MailMessage, type SmtpConfig } from '../mailer';
import { emailOptOutHash, legacyEmailOptOutHash, optOutCopyKey, signOptOutToken, verifyOptOutToken, withOptOut } from '../opt-out';

// NG-502 Ö-5: withOptOut refuses a secret other than emailOptOutSecret(). The env key is the
// suite's test secret, set before src/lib/env.ts is read at import; the env-reading tests below
// stub and re-import the module on their own.
vi.hoisted(() => {
  process.env.EMAIL_OPTOUT_SECRET = 'test-secret-at-least-thirty-two-characters';
});

/**
 * NG-42 — the opt-out link of a first message. `jsonTransport` runs nodemailer's
 * own message builder without a socket, so the header assertions read what
 * would really go out.
 */

const secret = 'test-secret-at-least-thirty-two-characters';
const baseUrl = 'https://app.example.invalid';
const message: MailMessage = { to: 'Invitee@Example.invalid', subject: 's', html: '<p>h</p>', text: 'h' };
const config: SmtpConfig = { host: 'h', port: 25, secure: false, auth: null, from: 'x <x@example.invalid>' };
const payload = { kind: 'unsubscribe', hash: emailOptOutHash('a@example.invalid', secret), source: 'invitation', tenantId: 't1' } as const;

function urlsIn(text: string): string[] {
  return [...text.matchAll(/https:\/\/\S+/g)].map((m) => m[0]);
}

describe('emailOptOutHash (NG-502 Ö-3: HMAC under the opt-out secret)', () => {
  it('is the same for any case and surrounding space, and is 64 hex characters', () => {
    const hash = emailOptOutHash('  A.Person@Example.invalid ', secret);
    expect(hash).toBe(emailOptOutHash('a.person@example.invalid', secret));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    'Ayşe Yılmaz <a.person@example.invalid>',
    '"Yılmaz, Ayşe" <A.Person@Example.invalid>',
    '"a <b@example.invalid>" <a.person@example.invalid>',
    '  <a.person@example.invalid>  ',
  ])('hashes the address inside %s', (to) => {
    expect(emailOptOutHash(to, secret)).toBe(emailOptOutHash('a.person@example.invalid', secret));
  });

  it('depends on the secret: without it a dictionary of addresses finds nothing', () => {
    const address = 'a.person@example.invalid';
    const h = emailOptOutHash(address, secret);
    expect(emailOptOutHash(address, 'x'.repeat(32))).not.toBe(h);
    expect(h).not.toBe(legacyEmailOptOutHash(address));
    expect(h).not.toContain('person');
  });

  it('is an HMAC, not the plain SHA-256 of the label and address (a bare sha256 would be recomputable)', () => {
    const plain = createHash('sha256').update('fonbridge:email-opt-out:v1:a.person@example.invalid', 'utf8').digest('hex');
    expect(emailOptOutHash('a.person@example.invalid', secret)).not.toBe(plain);
  });
});

describe('legacyEmailOptOutHash (NG-42 keyless SHA-256, read-only)', () => {
  it('still produces the NG-42 value, so opt-outs recorded before NG-502 stay findable', () => {
    // A recorded opt-out is found by this value, so it may never move.
    expect(legacyEmailOptOutHash('a.person@example.invalid')).toBe(
      createHash('sha256').update('fonbridge:email-opt-out:v1:a.person@example.invalid', 'utf8').digest('hex')
    );
  });

  it('is the same for any spelling of the address', () => {
    expect(legacyEmailOptOutHash('"a <b@example.invalid>" <A.Person@Example.invalid>')).toBe(
      legacyEmailOptOutHash('a.person@example.invalid')
    );
  });
});

describe('emailOptOutSecret', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function secretWith(values: Record<string, string | undefined>) {
    for (const [key, value] of Object.entries({ NEXTAUTH_SECRET: undefined, ...values })) vi.stubEnv(key, value);
    vi.resetModules();
    return (await import('@/lib/env')).emailOptOutSecret();
  }

  const OPT_OUT = 'o'.repeat(32);
  const AUTH = 'a'.repeat(32);

  it('uses its own key when one is set, so rotating AUTH_SECRET leaves the links alone', async () => {
    expect(await secretWith({ EMAIL_OPTOUT_SECRET: OPT_OUT, AUTH_SECRET: AUTH })).toBe(OPT_OUT);
    expect(await secretWith({ EMAIL_OPTOUT_SECRET: OPT_OUT, AUTH_SECRET: 'b'.repeat(32) })).toBe(OPT_OUT);
  });

  it.each([undefined, '', '   '])('falls back to AUTH_SECRET when EMAIL_OPTOUT_SECRET is %j', async (value) => {
    expect(await secretWith({ EMAIL_OPTOUT_SECRET: value, AUTH_SECRET: AUTH })).toBe(AUTH);
  });

  it('is null when neither is set', async () => {
    expect(await secretWith({ EMAIL_OPTOUT_SECRET: undefined, AUTH_SECRET: undefined })).toBeNull();
  });
});

describe('opt-out token', () => {
  it('round-trips what it signed', () => {
    expect(verifyOptOutToken(signOptOutToken(payload, secret), secret)).toEqual(payload);
  });

  it('carries no address in the clear', () => {
    const token = signOptOutToken(payload, secret);
    expect(Buffer.from(token.split('.')[0]!, 'base64url').toString()).not.toContain('@');
  });

  it('refuses a changed body, a changed signature and another secret', () => {
    const token = signOptOutToken(payload, secret);
    const [body, sig] = token.split('.') as [string, string];
    const other = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), t: 't2' })).toString('base64url');
    expect(verifyOptOutToken(`${other}.${sig}`, secret)).toBeNull();
    expect(verifyOptOutToken(`${body}.${sig.slice(0, -1)}A`, secret)).toBeNull();
    expect(verifyOptOutToken(token, `${secret}x`)).toBeNull();
  });

  it('NG-54: the source that picks the copy is inside the signature, so a changed source is refused', () => {
    const token = signOptOutToken({ ...payload, source: 'invitation' }, secret);
    const [body, sig] = token.split('.') as [string, string];
    const wire = JSON.parse(Buffer.from(body, 'base64url').toString()) as Record<string, unknown>;
    const retagged = Buffer.from(JSON.stringify({ ...wire, s: 'first-message' })).toString('base64url');
    expect(verifyOptOutToken(`${retagged}.${sig}`, secret)).toBeNull();
    expect(verifyOptOutToken(signOptOutToken({ ...payload, source: 'first-message' }, secret), secret)?.source).toBe('first-message');
  });

  it('NG-54: a decline from a first message gets its own copy key; the invitation and unsubscribe keep theirs', () => {
    expect(optOutCopyKey('decline', 'first-message')).toBe('stopOrg');
    expect(optOutCopyKey('decline', 'invitation')).toBe('decline');
    expect(optOutCopyKey('decline', 'beta-invite')).toBe('decline');
    expect(optOutCopyKey('unsubscribe', 'first-message')).toBe('unsubscribe');
  });

  it.each([null, undefined, 42, '', 'no-dot', '.', 'a.b', `${'x'.repeat(5000)}.y`])('refuses %s', (raw) => {
    expect(verifyOptOutToken(raw, secret)).toBeNull();
  });
});

describe('withOptOut', () => {
  const out = withOptOut(message, { baseUrl, secret, source: 'invitation', tenantId: 't1' });

  it('NG-502 Ö-5: refuses a secret that differs from emailOptOutSecret(), so the target hash cannot miss the suppression check', async () => {
    vi.stubEnv('EMAIL_OPTOUT_SECRET', 'x'.repeat(32));
    vi.resetModules();
    const fresh = await import('../opt-out');
    try {
      expect(() => fresh.withOptOut(message, { baseUrl, secret, source: 'invitation', tenantId: 't1' })).toThrow(/emailOptOutSecret/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps the message and points the header at the one-click endpoint', () => {
    expect(out).toMatchObject({ to: message.to, subject: 's' });
    expect(out.listUnsubscribe).toMatch(/^https:\/\/app\.example\.invalid\/api\/email\/opt-out\?t=/);
  });

  it('puts a decline link and an unsubscribe link in both bodies, each with its own kind', () => {
    const links = urlsIn(out.text!);
    expect(links).toHaveLength(2);
    const kinds = links.map((l) => verifyOptOutToken(new URL(l).searchParams.get('t'), secret)?.kind);
    expect(kinds.sort()).toEqual(['decline', 'unsubscribe']);
    for (const link of links) expect(out.html).toContain(link);
  });

  it('NG-54 Soru 2: a first-message mail says "Stop emails from this organisation" in both languages, and the invitation keeps its old decline text', () => {
    const first = withOptOut(message, { baseUrl, secret, source: 'first-message', tenantId: 't1' });
    expect(first.text).toContain('Bu kurumdan e-posta almak istemiyorum / Stop emails from this organisation:');
    expect(first.text).not.toContain('Bu daveti reddediyorum');
    expect(first.html).toContain('>Bu kurumdan e-posta almak istemiyorum<');
    expect(first.html).toContain('>Stop emails from this organisation<');
    expect(out.text).toContain('Bu daveti reddediyorum / Decline this invitation:');
    expect(out.text).not.toContain('Bu kurumdan e-posta almak istemiyorum');
    // The unsubscribe link does not change for either source.
    for (const mail of [first, out]) expect(mail.text).toContain('Bir daha e-posta almak istemiyorum / Stop emailing me:');
  });

  it('hashes the recipient the same way the suppression check does', () => {
    const token = new URL(out.listUnsubscribe!).searchParams.get('t');
    expect(verifyOptOutToken(token, secret)?.hash).toBe(emailOptOutHash('invitee@example.invalid', secret));
  });

  it('gives a "Name <address>" recipient the hash the suppression check looks up', () => {
    const named = withOptOut({ ...message, to: 'Davetli Kişi <Invitee@Example.invalid>' }, { baseUrl, secret, source: 'invitation', tenantId: 't1' });
    const token = new URL(named.listUnsubscribe!).searchParams.get('t');
    expect(verifyOptOutToken(token, secret)?.hash).toBe(emailOptOutHash('invitee@example.invalid', secret));
  });
});

describe('sendMail with an opt-out', () => {
  it('writes List-Unsubscribe and the RFC 8058 one-click header on the raw message', async () => {
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
    let raw = '';
    await sendMail(
      {
        sendMail: async (m) => {
          const info = (await transport.sendMail(m)) as unknown as { message: Buffer; messageId: string };
          raw = info.message.toString();
          return { messageId: info.messageId };
        },
      },
      config,
      withOptOut(message, { baseUrl, secret, source: 'invitation', tenantId: 't1' })
    );
    // nodemailer folds the long value onto a continuation line; the URL stays whole.
    expect(raw).toMatch(/^List-Unsubscribe:\s+<https:\/\/app\.example\.invalid\/api\/email\/opt-out\?t=[^\s>]+>$/m);
    expect(raw).toMatch(/^List-Unsubscribe-Post: List-Unsubscribe=One-Click$/m);
  });

  it('adds neither header to a mail without an opt-out', async () => {
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
    let raw = '';
    await sendMail(
      {
        sendMail: async (m) => {
          const info = (await transport.sendMail(m)) as unknown as { message: Buffer; messageId: string };
          raw = info.message.toString();
          return { messageId: info.messageId };
        },
      },
      config,
      message
    );
    expect(raw).not.toMatch(/List-Unsubscribe/i);
  });
});
