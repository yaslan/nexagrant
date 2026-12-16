import { beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * NG-554 N1 — POST /api/invitations stores the invited address through the one
 * sign-up normaliser (`normalizeSignupEmail`, src/lib/signup-email.ts), not a
 * local `.trim().toLowerCase()` copy. The invitation row is the write under test;
 * the transaction is a fake `tx` that records it.
 */

const state = vi.hoisted(() => ({
  upsert: vi.fn(async (args: { where: unknown; create: { email: string; tenantId: string } }) => ({
    id: 'inv-1',
    email: args.create.email,
    tenantId: args.create.tenantId,
    role: 'MEMBER',
    expires: new Date('2027-01-01T00:00:00Z'),
  })),
}));

vi.mock('@/lib/tenant', () => ({
  requireTenantApi: async () => ({
    ok: true,
    scope: { tenantId: 't-ng554', userId: 'u-ng554', role: 'TENANT_OWNER', workspaceIds: [], isPlatformAdmin: false },
  }),
}));
vi.mock('@/lib/billing/seat-limit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/billing/seat-limit')>();
  return { ...actual, assertSeatAvailable: vi.fn(async () => {}) };
});
vi.mock('@/lib/billing/nexagrant/usage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/billing/nexagrant/usage')>();
  return { ...actual, assertNgSeatAvailable: vi.fn(async () => {}) };
});
vi.mock('@/lib/db', () => ({
  withTenant: vi.fn(async (_tenantId: string, cb: (tx: unknown) => unknown) =>
    cb({
      membership: { findFirst: async () => null },
      invitation: { findUnique: async () => null, upsert: state.upsert },
      auditEvent: { create: async () => ({}) },
      tenant: { findUnique: async () => ({ name: 'Test Tenant' }) },
    })
  ),
}));
vi.mock('@/lib/email/mailer', () => ({ smtpMailer: () => null, reportMailNotConfigured: vi.fn() }));
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert: vi.fn() }));

const { POST } = await import('@/app/api/invitations/route');

async function invite(email: string): Promise<number> {
  const res = await POST(
    new Request('http://localhost/api/invitations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, role: 'MEMBER' }),
    })
  );
  return res.status;
}

beforeEach(() => {
  state.upsert.mockClear();
});

describe('NG-554 N1 — invitation address goes through the sign-up normaliser', () => {
  test('a spaced, mixed-case address is stored lower-cased and trimmed', async () => {
    await invite('  Davet.Edilen@Example.COM ');

    expect(state.upsert).toHaveBeenCalledTimes(1);
    const args = state.upsert.mock.calls[0]?.[0];
    expect(args?.create.email).toBe('davet.edilen@example.com');
    expect(args?.where).toEqual({ email_tenantId: { email: 'davet.edilen@example.com', tenantId: 't-ng554' } });
  });
});
