import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FirstMessageBody } from '@/lib/email/first-message-request';

/**
 * NG-97 review B1 + B3: POST /api/outreach/first-message.
 *  - B1: only TENANT_OWNER and TENANT_ADMIN may send a first message; every other role → 403 and
 *    sendFirstMessage is never called.
 *  - B3: `approved` must be the literal `true`; false, missing, or "true" → 400.
 * The route is driven directly with its collaborators mocked, so no database or SMTP is needed.
 */

const state = vi.hoisted(() => ({
  role: 'TENANT_OWNER' as string,
  /** NG-555 (Ö-5): the M1 gate. 'open' | 'off' | 'read-only'. */
  m1: 'open' as 'open' | 'off' | 'read-only',
}));

vi.mock('@/lib/modules/access', () => {
  class ModuleAccessError extends Error {
    constructor(
      readonly moduleId: string,
      readonly status: string,
      readonly reason: string
    ) {
      super(`Module ${moduleId} is not available (${status}/${reason}).`);
      this.name = 'ModuleAccessError';
    }
  }
  return {
    ModuleAccessError,
    assertModuleWrite: vi.fn(async (moduleId: string) => {
      if (state.m1 === 'off') throw new ModuleAccessError(moduleId, 'OFF', 'MODULE_OFF');
      if (state.m1 === 'read-only') throw new ModuleAccessError(moduleId, 'ON', 'READ_ONLY_PLAN');
    }),
  };
});

vi.mock('@/lib/tenant', () => ({
  requireTenantApi: vi.fn(async () => ({
    ok: true as const,
    scope: { tenantId: 'tenant-a', userId: 'user-1', role: state.role },
  })),
}));
vi.mock('@/lib/env', () => ({
  contactSubjectHashKey: () => 'test-subject-hash-key-0123456789abcdef',
  emailOptOutSecret: () => 'test-secret-for-optout-links-0123456789',
}));
vi.mock('@/lib/app-url', () => ({ appBaseUrl: () => 'https://app.example.test' }));
vi.mock('@/lib/db', () => ({ withTenant: vi.fn() }));
vi.mock('@/lib/email/first-contact', () => ({ contactSubjectHash: () => 'a'.repeat(64) }));
vi.mock('@/lib/email/first-contact-store', () => ({ claimFirstContact: vi.fn() }));
vi.mock('@/lib/email/first-message-send-setting', () => ({ readFirstMessageSendEnabled: vi.fn(async () => true) }));
vi.mock('@/lib/email/mailer', () => ({ smtpMailer: () => null }));
vi.mock('@/lib/email/first-message-send', () => ({
  sendFirstMessage: vi.fn(async () => ({ ok: true as const, messageId: '<route@smtp.test>' })),
}));

import { POST } from '@/app/api/outreach/first-message/route';
import { sendFirstMessage } from '@/lib/email/first-message-send';
import { asRole, can } from '@/lib/rbac';

const VALID = {
  recipient: 'ayse@partner.example.test',
  subject: 'Ortaklık daveti',
  html: '<p>Merhaba</p>',
  approved: true,
  fields: {
    senderOrganization: 'NexaGrant',
    senderPerson: 'Koordinatör',
    dataSource: 'Kamuya açık CORDIS kaydı',
    purpose: 'Ortaklık görüşmesi',
    privacyPolicyUrl: 'https://nexagrant.example/privacy',
  },
};

function withoutApproved(): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...VALID };
  delete copy.approved;
  return copy;
}

function request(body: unknown): Request {
  return new Request('https://app.example.test/api/outreach/first-message', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const send = vi.mocked(sendFirstMessage);

beforeEach(() => {
  send.mockClear();
  state.role = 'TENANT_OWNER';
  state.m1 = 'open';
});

describe('POST /api/outreach/first-message M1 module gate (NG-555 Ö-5)', () => {
  it('M1 OFF → 403 MODULE_OFF, and no mail is sent', async () => {
    state.m1 = 'off';
    const res = await POST(request(VALID));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ success: false, reason: 'MODULE_OFF', module: 'M1' });
    expect(send).not.toHaveBeenCalled();
  });

  it('M1 read-only plan (Discover) → 403 READ_ONLY_PLAN, and no mail is sent', async () => {
    state.m1 = 'read-only';
    const res = await POST(request(VALID));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ success: false, reason: 'READ_ONLY_PLAN', module: 'M1' });
    expect(send).not.toHaveBeenCalled();
  });

  it('M1 ON → the send runs as before (200)', async () => {
    state.m1 = 'open';
    const res = await POST(request(VALID));
    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('rbac: send_first_message (NG-97 review B1)', () => {
  it('is granted to TENANT_OWNER and TENANT_ADMIN only', () => {
    expect(can(asRole('TENANT_OWNER'), 'send_first_message')).toBe(true);
    expect(can(asRole('TENANT_ADMIN'), 'send_first_message')).toBe(true);
    for (const role of ['PIPELINE_MANAGER', 'WRITER', 'MEMBER', 'GUEST_PARTNER', 'EXPERT']) {
      expect(can(asRole(role), 'send_first_message'), role).toBe(false);
    }
  });
});

describe('POST /api/outreach/first-message role gate (NG-97 review B1)', () => {
  for (const role of ['MEMBER', 'GUEST_PARTNER', 'EXPERT', 'WRITER', 'PIPELINE_MANAGER']) {
    it(`${role} → 403, and nothing is sent`, async () => {
      state.role = role;
      const res = await POST(request(VALID));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ success: false, reason: 'forbidden_role' });
      expect(send).not.toHaveBeenCalled();
    });
  }

  for (const role of ['TENANT_OWNER', 'TENANT_ADMIN']) {
    it(`${role} → the send runs`, async () => {
      state.role = role;
      const res = await POST(request(VALID));
      expect(res.status).toBe(200);
      expect(send).toHaveBeenCalledTimes(1);
    });
  }
});

describe('POST /api/outreach/first-message approved literal (NG-97 review B3)', () => {
  for (const [label, approved] of [
    ['false', false],
    ['"true" (string)', 'true'],
    ['1', 1],
  ] as const) {
    it(`approved ${label} → 400, nothing sent`, async () => {
      const res = await POST(request({ ...VALID, approved }));
      expect(res.status).toBe(400);
      expect(send).not.toHaveBeenCalled();
    });
  }

  it('approved missing → 400, nothing sent', async () => {
    const res = await POST(request(withoutApproved()));
    expect(res.status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it('the schema accepts only the literal true', () => {
    expect(FirstMessageBody.safeParse(VALID).success).toBe(true);
    expect(FirstMessageBody.safeParse({ ...VALID, approved: false }).success).toBe(false);
    expect(FirstMessageBody.safeParse({ ...VALID, approved: 'true' }).success).toBe(false);
    expect(FirstMessageBody.safeParse(withoutApproved()).success).toBe(false);
  });
});
