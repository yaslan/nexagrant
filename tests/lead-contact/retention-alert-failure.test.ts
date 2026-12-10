import { beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * NG-516 Ö-3 (REVIEW-NG496-crw5-2): the failure alert of one tenant is itself a write. If it fails
 * (the SystemAlert insert throws), that must not end the loop: the tenants after the failing one
 * are still purged, and the failure is written to the log instead.
 *
 * Before the fix the `recordAlert` call inside the tenant `catch` had no try/catch of its own, so
 * its error left the loop at once and tenant B was never visited.
 */

const calls = vi.hoisted(() => ({
  deleted: [] as { tenantId: string; ids: string[] }[],
}));

function fakeTx(tenantId: string) {
  let served = false;
  return {
    leadContact: {
      findMany: vi.fn(async () => {
        if (served) return [];
        served = true;
        return [{ id: `${tenantId}-hidden` }];
      }),
      deleteMany: vi.fn(async ({ where }: { where: { tenantId: string; id: { in: string[] } } }) => {
        calls.deleted.push({ tenantId: where.tenantId, ids: where.id.in });
        return { count: where.id.in.length };
      }),
    },
    contactLog: { count: vi.fn(async () => 0) },
    deal: { updateMany: vi.fn(async () => ({ count: 0 })) },
    auditEvent: { create: vi.fn(async () => ({})) },
  };
}

vi.mock('@/lib/db', () => ({
  prisma: {
    tenant: { findMany: vi.fn(async () => [{ id: 'tenant-a' }, { id: 'tenant-b' }]) },
  },
  withTenant: vi.fn(async (tenantId: string, cb: (tx: unknown) => Promise<unknown>) => {
    if (tenantId === 'tenant-a') throw new Error('FK violation in tenant A');
    return cb(fakeTx(tenantId));
  }),
}));

vi.mock('@/lib/observability/system-alert', () => ({
  recordAlert: vi.fn(async () => {
    throw new Error('SystemAlert insert failed');
  }),
}));

const loggerError = vi.hoisted(() => vi.fn());
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: loggerError },
}));

const { purgeHiddenLeadContacts, LeadContactPurgeError } = await import('@/lib/lead-contact/retention');

describe('lead contact purge: a failing alert write does not stop the loop (NG-516 Ö-3)', () => {
  beforeEach(() => {
    calls.deleted.length = 0;
    loggerError.mockClear();
  });

  test('tenant B is still purged when tenant A fails AND its SystemAlert write fails', async () => {
    const run = purgeHiddenLeadContacts({ retentionDays: 180, now: new Date('2026-12-08T04:05:00.000Z') });
    await expect(run).rejects.toBeInstanceOf(LeadContactPurgeError);

    expect(calls.deleted).toEqual([{ tenantId: 'tenant-b', ids: ['tenant-b-hidden'] }]);
  });

  test('the run ends with the failed tenant named, and the lost alert is written to the log', async () => {
    const error = await purgeHiddenLeadContacts({ retentionDays: 180 }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LeadContactPurgeError);
    expect((error as InstanceType<typeof LeadContactPurgeError>).failedTenantIds).toEqual(['tenant-a']);
    expect(loggerError).toHaveBeenCalled();
    expect(String(loggerError.mock.calls[0]?.[0])).toMatch(/alert/i);
  });
});
