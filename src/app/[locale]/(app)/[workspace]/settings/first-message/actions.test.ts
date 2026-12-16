import { beforeEach, describe, expect, it, vi } from 'vitest';

import { can, asRole, type Action } from '@/lib/rbac';

/**
 * NG-511 (fix1): a MEMBER calling `saveFirstContactAction` directly, as a server action POST, is refused
 * by the `send_first_message` role door before any tenant row is read or written. The owner call is the
 * positive control: the same path saves the five Q7 parts.
 *
 * The role check here is the real `can()` from src/lib/rbac.ts, so the test fails if the action stops
 * asking for `send_first_message` (remove `{ can: 'send_first_message' }` and the MEMBER call succeeds).
 */

const session = vi.hoisted(() => ({ role: 'MEMBER' as string }));
const db = vi.hoisted(() => ({
  tenantFindUnique: vi.fn(async () => ({ settings: {} })),
  tenantUpdate: vi.fn(async () => ({})),
  auditCreate: vi.fn(async () => ({})),
}));

vi.mock('@/lib/tenant', () => ({
  requireTenantAction: async (opts: { can?: Action } = {}) => {
    const role = session.role;
    if (opts.can && !can(asRole(role), opts.can)) {
      throw new Error('FORBIDDEN_ROLE');
    }
    return { tenantId: 'tenant-a', userId: 'user-a', role };
  },
}));
vi.mock('@/lib/db', () => ({
  prisma: {},
  withTenant: (_tenantId: string, fn: (tx: unknown) => unknown) =>
    fn({
      tenant: { findUnique: db.tenantFindUnique, update: db.tenantUpdate },
      auditEvent: { create: db.auditCreate },
    }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));

const VALID = {
  senderOrganization: 'NexaGrant Danışmanlık',
  senderPerson: 'Ayşe Yılmaz, Proje Koordinatörü',
  dataSource: 'Kurumların kamuya açık web sitelerindeki iletişim bilgileri',
  purpose: 'Ortaklık ve proje konsorsiyumu daveti',
  privacyPolicyUrl: 'https://nexagrant.com/gizlilik',
};

function formOf(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}

const PREV = { status: 'idle' } as const;

describe('saveFirstContactAction: role door (NG-511 fix1)', () => {
  beforeEach(() => {
    db.tenantFindUnique.mockClear();
    db.tenantUpdate.mockClear();
    db.auditCreate.mockClear();
  });

  it('refuses a MEMBER before any tenant row is read or written', async () => {
    session.role = 'MEMBER';
    const { saveFirstContactAction } = await import('./actions');
    await expect(saveFirstContactAction(PREV, formOf(VALID))).rejects.toThrow('FORBIDDEN_ROLE');
    expect(db.tenantFindUnique).not.toHaveBeenCalled();
    expect(db.tenantUpdate).not.toHaveBeenCalled();
    expect(db.auditCreate).not.toHaveBeenCalled();
  });

  it('positive control: a TENANT_OWNER saves the five parts and writes one audit row', async () => {
    session.role = 'TENANT_OWNER';
    const { saveFirstContactAction } = await import('./actions');
    await expect(saveFirstContactAction(PREV, formOf(VALID))).resolves.toEqual({ status: 'ok' });
    expect(db.tenantUpdate).toHaveBeenCalledTimes(1);
    expect(db.auditCreate).toHaveBeenCalledTimes(1);
  });
});
