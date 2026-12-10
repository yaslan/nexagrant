import { beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * NG-516 Ö-2 (REVIEW-NG496-crw5-2): when one tenant fails, `purgeHiddenLeadContacts` has already
 * written that tenant's SystemAlert. The job must then only log and rethrow; a second, run-level
 * alert would double every failure in the operator's alert list.
 */

const recordAlert = vi.hoisted(() => vi.fn(async () => ({ status: 'recorded', id: 'alert-1', deduped: false })));
const loggerError = vi.hoisted(() => vi.fn());

vi.mock('@/lib/observability/system-alert', () => ({ recordAlert }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: loggerError },
}));
vi.mock('@/lib/lead-contact/retention', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/lead-contact/retention')>();
  return {
    ...actual,
    purgeHiddenLeadContacts: vi.fn(async () => {
      throw new actual.LeadContactPurgeError(
        ['tenant-a'],
        [new Error('FK violation in tenant A')],
        { deletedCount: 0, contactLogCount: 0, tenantCount: 0, cutoff: '2026-06-11T04:05:00.000Z', retentionDays: 180 },
      );
    }),
  };
});

const { leadContactPurgeTask } = await import('@/lib/jobs/tasks/lead-contact-purge');
const { LeadContactPurgeError } = await import('@/lib/lead-contact/retention');

const helpers = {
  job: { id: 1, attempts: 1, max_attempts: 5 },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
} as unknown as Parameters<typeof leadContactPurgeTask>[1];

describe('lead-contact-purge job: one tenant failure gives one alert, not two (NG-516 Ö-2)', () => {
  beforeEach(() => {
    recordAlert.mockClear();
    loggerError.mockClear();
  });

  test('the job rethrows the purge error and writes no run-level SystemAlert', async () => {
    const run = leadContactPurgeTask({}, helpers);
    await expect(run).rejects.toBeInstanceOf(LeadContactPurgeError);
    expect(recordAlert).not.toHaveBeenCalled();
  });

  test('the job logs the failure once', async () => {
    await expect(leadContactPurgeTask({}, helpers)).rejects.toBeInstanceOf(LeadContactPurgeError);
    expect(loggerError).toHaveBeenCalledWith('[lead-contact-purge] some tenants failed', expect.any(Object));
  });
});
