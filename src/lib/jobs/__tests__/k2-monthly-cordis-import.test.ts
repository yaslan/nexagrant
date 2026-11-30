import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JobHelpers } from 'graphile-worker';

// NG-45 (c): the scheduled K2 CORDIS run loads the real HORIZON dump through the
// TypeScript importer. It must not call the Python worker, whose pipeline is
// the MOCK-only sample dataset.
const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
vi.stubGlobal('fetch', fetchMock);

const runCordisImportMock = vi.fn();
const generatePartnerProfilesMock = vi.fn(async () => ({
  updatedProfiles: 2,
  updatedCoParticipations: 3,
  durationMs: 1,
}));

vi.mock('@/lib/k2-cordis/importer', () => ({
  runCordisImport: (...args: unknown[]) => runCordisImportMock(...args),
}));
vi.mock('@/lib/k2-cordis/partnerProfileJob', () => ({
  generatePartnerProfiles: () => generatePartnerProfilesMock(),
}));
const recordAlertMock = vi.fn(async (_alert: Record<string, unknown>) => {});
vi.mock('@/lib/observability/system-alert', () => ({
  recordAlert: (alert: Record<string, unknown>) => recordAlertMock(alert),
}));

const { k2MonthlyCordisTask, runK2MonthlyCordisImport } = await import('../tasks/k2-monthly-cordis');

function helpersFor(): JobHelpers {
  const noop = () => {};
  return {
    job: { id: '12', attempts: 1, max_attempts: 5 } as unknown as JobHelpers['job'],
    logger: { info: noop, warn: noop, error: noop, debug: noop } as unknown as JobHelpers['logger'],
  } as unknown as JobHelpers;
}

const okRun = {
  success: true,
  runId: 'run-ok',
  rowCounts: { projects: 24419, organizations: 36164, participations: 151089, topics: 24419, scivocs: 53445 },
  durationMs: 1000,
};

afterEach(() => {
  fetchMock.mockClear();
  runCordisImportMock.mockReset();
  generatePartnerProfilesMock.mockClear();
});

describe('k2-monthly-cordis loads the real HORIZON source (NG-45 c)', () => {
  it('the scheduled task runs the HORIZON importer, not the worker', async () => {
    runCordisImportMock.mockResolvedValue(okRun);

    await k2MonthlyCordisTask({ month: '2026-11' }, helpersFor());

    expect(runCordisImportMock).toHaveBeenCalledWith({ dataset: 'HORIZON' });
    expect(generatePartnerProfilesMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a successful import returns its outcome and row counts', async () => {
    runCordisImportMock.mockResolvedValue(okRun);

    const out = await runK2MonthlyCordisImport({ month: '2026-11' });

    expect(out).toMatchObject({
      success: true,
      workerResponse: { runId: 'run-ok', rowCounts: okRun.rowCounts },
    });
  });

  it('an import failure is success:false and does not rebuild profiles', async () => {
    runCordisImportMock.mockResolvedValue({
      success: false,
      runId: 'run-x',
      errorCode: 'SKIP_LIMIT_EXCEEDED',
      rowCounts: { projects: 0, organizations: 0, participations: 0, topics: 0, scivocs: 0 },
    });

    const out = await runK2MonthlyCordisImport({ month: '2026-11' });

    expect(out).toMatchObject({ success: false, error: 'SKIP_LIMIT_EXCEEDED' });
    expect(generatePartnerProfilesMock).not.toHaveBeenCalled();
  });

  it('an unchanged dump (file hash) is a successful no-op', async () => {
    runCordisImportMock.mockResolvedValue({ success: true, skipped: true, runId: 'run-skip', rowCounts: {} });

    const out = await runK2MonthlyCordisImport({ month: '2026-11' });

    expect(out).toMatchObject({ success: true, workerResponse: { skipped: true } });
    expect(generatePartnerProfilesMock).not.toHaveBeenCalled();
  });

  it('refuses a malformed payload.month as success:false with an alert, and never starts the import (NG-403)', async () => {
    recordAlertMock.mockClear();

    const out = await runK2MonthlyCordisImport({ month: '2026-13' });

    expect(out).toMatchObject({ success: false, error: expect.stringMatching(/month must look like YYYY-MM/) });
    expect(recordAlertMock).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', source: 'k2_monthly_cordis', dedupeKey: 'k2:invalid-month' })
    );
    expect(runCordisImportMock).not.toHaveBeenCalled();
    expect(generatePartnerProfilesMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the scheduled task does not throw on a malformed payload.month: it alerts and never starts the import', async () => {
    recordAlertMock.mockClear();

    await expect(k2MonthlyCordisTask({ month: '2026-13' }, helpersFor())).resolves.toBeUndefined();

    expect(recordAlertMock).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'k2:invalid-month' }));
    expect(runCordisImportMock).not.toHaveBeenCalled();
    expect(generatePartnerProfilesMock).not.toHaveBeenCalled();
  });

  it('a non-string payload.month (number) is refused the same way, without touching the importer', async () => {
    recordAlertMock.mockClear();

    const out = await runK2MonthlyCordisImport({ month: 202611 as unknown as string });

    expect(out).toMatchObject({ success: false });
    expect(recordAlertMock).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'k2:invalid-month' }));
    expect(runCordisImportMock).not.toHaveBeenCalled();
  });
});
