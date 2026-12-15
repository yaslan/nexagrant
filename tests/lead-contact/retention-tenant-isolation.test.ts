import { beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * NG-496 fix1 (review B2): a failure in one tenant must not stop the purge for the tenants after
 * it. Tenant A's transaction throws; tenant B's hidden person must still be deleted, A gets its own
 * SystemAlert carrying `meta.tenantId`, and the run ends with one error naming A.
 *
 * Before fix1 the loop had no try/catch: A's error left the function at once, B was never visited
 * and the job wrote one alert without a tenant id.
 */

const calls = vi.hoisted(() => ({
  deleted: [] as { tenantId: string; ids: string[] }[],
  alerts: [] as { level: string; source: string; message: string; meta?: Record<string, unknown> }[],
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
    contactLog: { count: vi.fn(async () => 2) },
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
  recordAlert: vi.fn(async (input: (typeof calls.alerts)[number]) => {
    calls.alerts.push(input);
    return { status: 'recorded', id: 'alert-1', deduped: false };
  }),
}));

const { purgeHiddenLeadContacts, LEAD_CONTACT_PURGE_ALERT_SOURCE } = await import('@/lib/lead-contact/retention');

describe('lead contact purge: one failing tenant does not stop the others (NG-496 fix1 B2)', () => {
  beforeEach(() => {
    calls.deleted.length = 0;
    calls.alerts.length = 0;
  });

  test('tenant B is purged although tenant A, earlier in the loop, throws', async () => {
    const run = purgeHiddenLeadContacts({ retentionDays: 180, now: new Date('2026-12-08T04:05:00.000Z') });
    await expect(run).rejects.toThrow(/tenant-a/);

    expect(calls.deleted).toEqual([{ tenantId: 'tenant-b', ids: ['tenant-b-hidden'] }]);
  });

  test('the failing tenant gets its own alert with its tenant id; the healthy one gets none', async () => {
    const error = await purgeHiddenLeadContacts({ retentionDays: 180 }).catch((e: unknown) => e);

    expect(calls.alerts).toHaveLength(1);
    expect(calls.alerts[0]).toMatchObject({
      level: 'error',
      source: 'lead-contact-purge',
      meta: { tenantId: 'tenant-a' },
    });
    expect(calls.alerts[0]!.message).toContain('FK violation in tenant A');
    expect(LEAD_CONTACT_PURGE_ALERT_SOURCE).toBe('lead-contact-purge');

    expect(error).toMatchObject({
      name: 'LeadContactPurgeError',
      failedTenantIds: ['tenant-a'],
      partial: { deletedCount: 1, contactLogCount: 2, tenantCount: 1 },
    });
  });

  test('tenantIds narrows the tenant list; the cron default asks for every tenant', async () => {
    const { prisma } = await import('@/lib/db');
    const findMany = vi.mocked(prisma.tenant.findMany);

    findMany.mockClear();
    await purgeHiddenLeadContacts({ retentionDays: 180, tenantIds: ['tenant-b'] }).catch(() => undefined);
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: { in: ['tenant-b'] } } }));

    findMany.mockClear();
    await purgeHiddenLeadContacts({ retentionDays: 180 }).catch(() => undefined);
    expect(findMany.mock.lastCall?.[0]).not.toHaveProperty('where');
  });
});
