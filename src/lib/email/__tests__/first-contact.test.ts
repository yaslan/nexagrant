import { describe, expect, it, vi } from 'vitest';
import { createHash, createHmac } from 'node:crypto';

// NG-502 Ö-5: withOptOut refuses a secret other than emailOptOutSecret(), so the env key is the
// test secret (set before src/lib/env.ts is read at import).
vi.hoisted(() => {
  process.env.EMAIL_OPTOUT_SECRET = 's'.repeat(32);
});

import {
  contactSubjectHash,
  crossTenantCooldownActive,
  FIRST_MESSAGE_FIELDS,
  missingFirstMessageFields,
  parseCooldownDays,
} from '../first-contact';
import { prepareFirstMessage } from '../first-message';
import { emailOptOutHash, signOptOutToken, verifyOptOutToken } from '../opt-out';

/**
 * NG-54 — the first-message rules of the lawyer's answers of 2026-12-08 (Q5, Q6, Q7).
 * The cooldown is passed in, as the store reads it from PlatformSetting; 14 below is the
 * seeded value, not a constant of the code.
 */

const DAY = 86_400_000;
const KEY = 'k'.repeat(32);
const COOLDOWN = 14;
const now = new Date('2026-12-08T12:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * DAY);

describe('crossTenantCooldownActive (lawyer Q5: per person, across tenants)', () => {
  it('stops a second tenant inside the period after the first tenant wrote', () => {
    expect(crossTenantCooldownActive([{ tenantId: 'A', sentAt: daysAgo(3) }], 'B', now, COOLDOWN)).toBe(true);
  });

  it('stops it up to the last moment of the period, and frees it exactly at its end', () => {
    expect(crossTenantCooldownActive([{ tenantId: 'A', sentAt: new Date(daysAgo(14).getTime() + 1) }], 'B', now, COOLDOWN)).toBe(true);
    expect(crossTenantCooldownActive([{ tenantId: 'A', sentAt: daysAgo(14) }], 'B', now, COOLDOWN)).toBe(false);
    expect(crossTenantCooldownActive([{ tenantId: 'A', sentAt: daysAgo(20) }], 'B', now, COOLDOWN)).toBe(false);
  });

  it('pins the exact 14-day boundary: 1 ms earlier free, exactly 14 days free, 1 ms later waits', () => {
    const at = (t: Date) => [{ tenantId: 'A', sentAt: t }];
    expect(crossTenantCooldownActive(at(new Date(daysAgo(14).getTime() - 1)), 'B', now, COOLDOWN)).toBe(false);
    expect(crossTenantCooldownActive(at(daysAgo(14)), 'B', now, COOLDOWN)).toBe(false);
    expect(crossTenantCooldownActive(at(new Date(daysAgo(14).getTime() + 1)), 'B', now, COOLDOWN)).toBe(true);
  });

  it('13 days 23 h 59 min after the first message still waits (one minute before the end)', () => {
    expect(crossTenantCooldownActive([{ tenantId: 'A', sentAt: new Date(daysAgo(14).getTime() + 60_000) }], 'B', now, COOLDOWN)).toBe(true);
  });

  it("never stops the sender's own messages (the day 5/10/14 follow-ups)", () => {
    expect(crossTenantCooldownActive([{ tenantId: 'A', sentAt: daysAgo(1) }], 'A', now, COOLDOWN)).toBe(false);
  });

  it('counts any other tenant, among the sender’s own rows too', () => {
    const rows = [
      { tenantId: 'B', sentAt: daysAgo(1) },
      { tenantId: 'A', sentAt: daysAgo(2) },
    ];
    expect(crossTenantCooldownActive(rows, 'B', now, COOLDOWN)).toBe(true);
    expect(crossTenantCooldownActive(rows, 'C', now, COOLDOWN)).toBe(true);
  });

  it('counts a row dated after now (clock skew) as inside the period', () => {
    expect(crossTenantCooldownActive([{ tenantId: 'A', sentAt: new Date(now.getTime() + DAY) }], 'B', now, COOLDOWN)).toBe(true);
  });

  it('follows the configured length, not a fixed 14', () => {
    const rows = [{ tenantId: 'A', sentAt: daysAgo(10) }];
    expect(crossTenantCooldownActive(rows, 'B', now, 7)).toBe(false);
    expect(crossTenantCooldownActive(rows, 'B', now, 30)).toBe(true);
  });
});

describe('parseCooldownDays', () => {
  it.each([1, 14, 365])('accepts %j', (v) => expect(parseCooldownDays(v)).toBe(v));
  it.each([undefined, null, 0, -1, 1.5, 366, '14', true])('refuses %j (fail closed)', (v) => expect(parseCooldownDays(v)).toBeNull());
});

describe('contactSubjectHash (lawyer Q6: HMAC, never the address)', () => {
  it('is the same for any case, space and display name', () => {
    const h = contactSubjectHash('a.person@example.invalid', KEY);
    expect(contactSubjectHash('  A.Person@Example.invalid ', KEY)).toBe(h);
    expect(contactSubjectHash('Ayşe Yılmaz <A.Person@example.invalid>', KEY)).toBe(h);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it('depends on the key, so a dictionary of addresses without it finds nothing', () => {
    const address = 'a.person@example.invalid';
    const h = contactSubjectHash(address, KEY);
    expect(contactSubjectHash(address, 'x'.repeat(32))).not.toBe(h);
    expect(h).not.toBe(createHash('sha256').update(address).digest('hex'));
    expect(h).not.toBe(emailOptOutHash(address, KEY));
    expect(h).not.toContain('person');
  });
});

describe('missingFirstMessageFields (lawyer Q7: five required parts)', () => {
  const complete = {
    senderOrganization: 'Org',
    senderPerson: 'Person',
    dataSource: 'CORDIS',
    purpose: 'Partner search',
    privacyPolicyUrl: 'https://app.example.invalid/privacy',
    optOutUrl: 'https://app.example.invalid/api/email/opt-out?t=x',
  };

  it('passes a complete message', () => expect(missingFirstMessageFields(complete)).toEqual([]));

  it.each(FIRST_MESSAGE_FIELDS)('reports %s when it is blank', (field) => {
    expect(missingFirstMessageFields({ ...complete, [field]: '  ' })).toEqual([field]);
    expect(missingFirstMessageFields({ ...complete, [field]: undefined })).toEqual([field]);
  });

  it('wants the two links to be web links', () => {
    expect(missingFirstMessageFields({ ...complete, privacyPolicyUrl: 'privacy', optOutUrl: 'javascript:alert(1)' })).toEqual([
      'privacyPolicyUrl',
      'optOutUrl',
    ]);
  });
});

describe('prepareFirstMessage (the opt-out link is in every first message)', () => {
  const privacy = 'https://app.example.invalid/tr/privacy';
  const fields = { senderOrganization: 'Org', senderPerson: 'Person', dataSource: 'CORDIS', purpose: 'Partner search', privacyPolicyUrl: privacy };
  const optOut = { baseUrl: 'https://app.example.invalid', secret: 's'.repeat(32), tenantId: 't1', subjectHashKey: KEY };
  const message = { to: 'Ayşe <a.person@example.invalid>', subject: 's', html: `<p>${privacy}</p>`, text: `body ${privacy}` };

  it('adds List-Unsubscribe and both links, and the unsubscribe link carries the HMAC', () => {
    const out = prepareFirstMessage(message, fields, optOut);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.message.listUnsubscribe).toContain('/api/email/opt-out?t=');
    expect(out.message.text).toContain(out.message.listUnsubscribe);
    expect(out.message.html).toContain('/api/email/opt-out?t=');
    const token = new URL(out.message.listUnsubscribe!).searchParams.get('t');
    const payload = verifyOptOutToken(token, optOut.secret);
    expect(payload).toMatchObject({ kind: 'unsubscribe', source: 'first-message', subject: contactSubjectHash('a.person@example.invalid', KEY) });
    expect(token).not.toContain('person');
  });

  it('is not ready when a part is missing', () => {
    expect(prepareFirstMessage(message, { ...fields, purpose: '' }, optOut)).toEqual({ ok: false, missing: ['purpose'] });
  });

  it('is not ready when the template dropped the privacy link from the body', () => {
    expect(prepareFirstMessage({ ...message, html: '<p>no link</p>' }, fields, optOut)).toEqual({ ok: false, missing: ['privacyPolicyUrl'] });
    expect(prepareFirstMessage({ ...message, text: 'no link' }, fields, optOut)).toEqual({ ok: false, missing: ['privacyPolicyUrl'] });
  });
});

describe('opt-out token, NG-54 field', () => {
  const secret = 's'.repeat(32);
  const base = { kind: 'unsubscribe', hash: emailOptOutHash('a@example.invalid', secret), source: 'invitation', tenantId: 't1' } as const;

  it('still verifies a token issued before NG-54 (no subject)', () => {
    expect(verifyOptOutToken(signOptOutToken(base, secret), secret)).toEqual(base);
  });

  it('refuses a token whose subject is not a hex digest', () => {
    const body = Buffer.from(JSON.stringify({ v: 1, k: 'u', h: base.hash, s: 'invitation', t: 't1', b: 'a@example.invalid' })).toString('base64url');
    const key = createHmac('sha256', secret).update('fonbridge:email-opt-out:v1').digest();
    const sig = createHmac('sha256', key).update(body).digest('base64url');
    expect(verifyOptOutToken(`${body}.${sig}`, secret)).toBeNull();
  });
});
