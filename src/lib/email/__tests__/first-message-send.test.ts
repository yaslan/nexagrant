import { describe, expect, it, vi } from 'vitest';

// NG-502 Ö-5: withOptOut refuses a secret other than emailOptOutSecret(), so the env key is
// OPTIONS.secret (set before src/lib/env.ts is read at import), as the route passes it.
vi.hoisted(() => {
  process.env.EMAIL_OPTOUT_SECRET = 'test-secret-for-optout-links-0123456789';
});

import { MailSendError, type Mailer } from '../mailer';
import { sendFirstMessage, type FirstMessageDraft, type FirstMessageSendDeps } from '../first-message-send';
import { isFirstMessageSendOn } from '../first-message-send-setting';

const OPTIONS = {
  baseUrl: 'https://app.example.test',
  secret: 'test-secret-for-optout-links-0123456789',
  subjectHashKey: 'test-subject-hash-key-0123456789abcdef',
};

const DRAFT: FirstMessageDraft = {
  tenantId: 'tenant-a',
  approvedByUserId: 'user-1',
  recipient: 'Ayse Partner <ayse@partner.example.test>',
  subject: 'Ortaklık daveti',
  html: '<p>Merhaba</p><p><a href="https://nexagrant.example/privacy">Gizlilik</a></p>',
  text: 'Merhaba\nhttps://nexagrant.example/privacy',
  fields: {
    senderOrganization: 'NexaGrant',
    senderPerson: 'Koordinatör',
    dataSource: 'Kamuya açık CORDIS kaydı',
    purpose: 'Ortaklık görüşmesi',
    privacyPolicyUrl: 'https://nexagrant.example/privacy',
  },
};

function deps(overrides: Partial<FirstMessageSendDeps> & { send?: Mailer } = {}) {
  const send = overrides.send ?? vi.fn(async () => ({ messageId: '<id-1@smtp.test>' }));
  const audit = vi.fn(async () => undefined);
  const base: FirstMessageSendDeps = {
    isEnabled: async () => true,
    mailer: send,
    claim: async () => ({ ok: true }),
    audit,
    subjectHash: () => 'a'.repeat(64),
    ...overrides,
  };
  return { base, send, audit };
}

describe('sendFirstMessage (NG-97)', () => {
  it('sends nothing while the switch is off (fail → pass)', async () => {
    const { base, send, audit } = deps({ isEnabled: async () => false });
    const result = await sendFirstMessage(DRAFT, OPTIONS, base);
    expect(result).toEqual({ ok: false, reason: 'disabled' });
    expect(send).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses when SMTP is not configured, before any claim is made', async () => {
    const claim = vi.fn(async () => ({ ok: true as const }));
    const { base } = deps({ mailer: null, claim });
    expect(await sendFirstMessage(DRAFT, OPTIONS, base)).toEqual({ ok: false, reason: 'not-configured' });
    expect(claim).not.toHaveBeenCalled();
  });

  it('refuses a draft missing a required part of lawyer Q7, and sends nothing', async () => {
    const { base, send } = deps();
    const draft = { ...DRAFT, fields: { ...DRAFT.fields, purpose: '   ' } };
    const result = await sendFirstMessage(draft, OPTIONS, base);
    expect(result).toEqual({ ok: false, reason: 'incomplete', missing: ['purpose'] });
    expect(send).not.toHaveBeenCalled();
  });

  it('sends with List-Unsubscribe and both opt-out links, and records acceptance without the address', async () => {
    let sent: { listUnsubscribe?: string; html: string; to: string } | undefined;
    const send = vi.fn(async (message: { listUnsubscribe?: string; html: string; to: string }) => {
      sent = message;
      return { messageId: '<ok@smtp.test>' };
    });
    const { base, audit } = deps({ send });
    const result = await sendFirstMessage(DRAFT, OPTIONS, base);

    expect(result).toEqual({ ok: true, messageId: '<ok@smtp.test>' });
    expect(sent?.listUnsubscribe).toMatch(/^https:\/\/app\.example\.test\/api\/email\/opt-out\?t=/);
    expect(sent?.html).toContain('/api/email/opt-out?t=');
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'outreach.first_message.accepted',
        target: 'a'.repeat(64),
        data: expect.objectContaining({ smtpAccepted: true, approvedByUserId: 'user-1' }),
      })
    );
    const everything = JSON.stringify(audit.mock.calls);
    expect(everything).not.toContain('ayse@partner.example.test');
  });

  it('refuses a recipient that is on the block list, and sends nothing', async () => {
    const { base, send, audit } = deps({ claim: async () => ({ ok: false, reason: 'blocked' }) });
    const result = await sendFirstMessage(DRAFT, OPTIONS, base);
    expect(result).toEqual({ ok: false, reason: 'blocked' });
    expect(send).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ type: 'outreach.first_message.refused', data: expect.objectContaining({ reason: 'blocked' }) }));
  });

  it('refuses a second first message inside another tenant\'s cooldown', async () => {
    const { base, send } = deps({ claim: async () => ({ ok: false, reason: 'wait' }) });
    expect(await sendFirstMessage(DRAFT, OPTIONS, base)).toEqual({ ok: false, reason: 'wait' });
    expect(send).not.toHaveBeenCalled();
  });

  it('records an SMTP refusal by code only, and keeps the cooldown claimed', async () => {
    const send = vi.fn(async () => {
      throw new MailSendError('EENVELOPE', 550);
    });
    const claim = vi.fn(async () => ({ ok: true as const }));
    const { base, audit } = deps({ send, claim });
    const result = await sendFirstMessage(DRAFT, OPTIONS, base);
    expect(result).toEqual({ ok: false, reason: 'smtp-refused', code: 'smtp:EENVELOPE:550' });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ type: 'outreach.first_message.refused', data: expect.objectContaining({ code: 'smtp:EENVELOPE:550' }) }));
  });

  it('refusal audit failing still returns the refusal, not a thrown error (NG-97 Ö3, claim-red)', async () => {
    // A failed audit write must not become a 500: the refusal is the answer, the log only the error class.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const send = vi.fn(async () => ({ messageId: '<never@smtp.test>' }));
      const audit = vi.fn(async () => {
        throw new Error('db down');
      });
      const { base } = deps({ send, audit, claim: async () => ({ ok: false, reason: 'blocked' }) });
      const result = await sendFirstMessage(DRAFT, OPTIONS, base);

      expect(result).toEqual({ ok: false, reason: 'blocked' });
      expect(send).not.toHaveBeenCalled();
      expect(JSON.stringify(errors.mock.calls)).not.toContain('db down');
    } finally {
      errors.mockRestore();
    }
  });

  it('refusal audit failing after an SMTP refusal still returns smtp-refused with its code (NG-97 Ö3)', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const send = vi.fn(async () => {
        throw new MailSendError('EENVELOPE', 550);
      });
      const audit = vi.fn(async () => {
        throw new Error('db down');
      });
      const { base } = deps({ send, audit });
      const result = await sendFirstMessage(DRAFT, OPTIONS, base);

      expect(result).toEqual({ ok: false, reason: 'smtp-refused', code: 'smtp:EENVELOPE:550' });
      expect(JSON.stringify(errors.mock.calls)).not.toContain('db down');
    } finally {
      errors.mockRestore();
    }
  });

  it('accepted audit patlarsa ok:true, refused yok (NG-97 review B2)', async () => {
    // The SMTP server accepted the message; only the audit write fails afterwards.
    const send = vi.fn(async () => ({ messageId: '<ok-2@smtp.test>' }));
    const audit = vi.fn(async (event: { type: string }) => {
      if (event.type === 'outreach.first_message.accepted') throw new Error('db down');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { base } = deps({ send, audit });
      const result = await sendFirstMessage(DRAFT, OPTIONS, base);

      expect(result).toEqual({ ok: true, messageId: '<ok-2@smtp.test>' });
      expect(send).toHaveBeenCalledTimes(1);
      const types = audit.mock.calls.map(([event]) => event.type);
      expect(types).toEqual(['outreach.first_message.accepted']);
      // The log carries the error class only, never its text.
      expect(JSON.stringify(errors.mock.calls)).not.toContain('db down');
      expect(JSON.stringify(errors.mock.calls)).toContain('Error');
    } finally {
      errors.mockRestore();
    }
  });
});

describe('isFirstMessageSendOn (NG-97 switch)', () => {
  it('is on only for the JSON boolean true', () => {
    expect(isFirstMessageSendOn(true)).toBe(true);
    expect(isFirstMessageSendOn(false)).toBe(false);
    expect(isFirstMessageSendOn(undefined)).toBe(false);
    expect(isFirstMessageSendOn(null)).toBe(false);
    expect(isFirstMessageSendOn('true')).toBe(false);
    expect(isFirstMessageSendOn(1)).toBe(false);
  });
});
