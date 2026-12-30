import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma, type TenantTx } from '@/lib/db';
import { readModulesPageState } from '@/app/[locale]/(app)/[workspace]/settings/modules/read-state';

/**
 * NG-624 (fix F1). Against the real database: a failing M18 add-on read must not take the
 * plan and the module cards down with it. A Postgres error aborts the whole transaction, so
 * a `catch` inside the same transaction would not be enough; the add-on read has to run in
 * its own transaction.
 */
const RUN = `ng624-read-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const TENANT = RUN;
const TENANT_NAME = 'NG-624 read isolation (internal)';

describe('NG-624 — modules page read: add-on failure is isolated from the plan', () => {
  beforeAll(async () => {
    await prisma.tenant.create({
      data: { id: TENANT, name: TENANT_NAME, slug: TENANT, country: 'TR', orgType: 'SME' },
    });
    await prisma.subscription.create({
      data: { tenantId: TENANT, planId: 'free', status: 'ACTIVE' },
    });
  });

  afterAll(async () => {
    await prisma.addOn.deleteMany({ where: { tenantId: TENANT } });
    await prisma.subscription.deleteMany({ where: { tenantId: TENANT } });
    await prisma.tenant.deleteMany({ where: { id: TENANT } });
    await prisma.$disconnect();
  });

  it('a real DB error in the add-on read leaves the plan and tenant name; only the add-on is null', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const state = await readModulesPageState({
        tenantId: TENANT,
        role: 'TENANT_OWNER',
        isPlatformAdmin: false,
        locale: 'tr',
        readAddon: async (tx: TenantTx) => {
          // A real Postgres error (division by zero) inside the add-on read.
          await tx.$executeRawUnsafe('SELECT 1/0');
          return { status: 'notForSale', endsAt: null };
        },
      });

      expect(state.plan).not.toBeNull();
      expect(state.tenantName).toBe(TENANT_NAME);
      expect(state.m18Addon).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it('a healthy read gives the plan and the add-on status together', async () => {
    const state = await readModulesPageState({
      tenantId: TENANT,
      role: 'TENANT_OWNER',
      isPlatformAdmin: false,
      locale: 'tr',
    });

    expect(state.plan).not.toBeNull();
    expect(state.tenantName).toBe(TENANT_NAME);
    expect(state.m18Addon).toEqual({ status: 'notForSale', endsAtLabel: null, endsInPast: false });
  });
});
