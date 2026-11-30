import { beforeEach, describe, expect, it, vi } from 'vitest';

// `pnpm jobs:k2` must drive the HORIZON importer (the scheduled path), not the
// Python worker. The importer is mocked so this test never touches the database.
const runImportMock = vi.fn();
vi.mock('../src/lib/jobs/tasks/k2-monthly-cordis', () => ({
  runK2MonthlyCordisImport: (...args: unknown[]) => runImportMock(...args),
}));

const { runManualK2 } = await import('../scripts/run-k2-monthly');

const okResult = { success: true, message: 'CORDIS HORIZON import finished successfully' };

beforeEach(() => {
  runImportMock.mockReset();
  runImportMock.mockResolvedValue(okResult);
});

describe('pnpm jobs:k2 manual run (NG-406 K2-1)', () => {
  it.each(['2026-9', '2026-13', '26-09', '2026/09', 'garbage', ''])(
    'refuses --month %j with exit 2 and never calls the importer',
    async (month) => {
      const outcome = await runManualK2(month);

      expect(outcome.exitCode).toBe(2);
      expect(outcome.error).toContain('YYYY-MM');
      expect(runImportMock).not.toHaveBeenCalled();
    }
  );

  it('runs the HORIZON importer once for a valid month', async () => {
    const outcome = await runManualK2('2026-09');

    expect(runImportMock).toHaveBeenCalledTimes(1);
    expect(runImportMock).toHaveBeenCalledWith({ month: '2026-09' });
    expect(outcome).toEqual({ exitCode: 0, result: okResult });
  });

  it('defaults to the current UTC month when no --month is given', async () => {
    await runManualK2(undefined);

    const expected = new Date().toISOString().slice(0, 7);
    expect(runImportMock).toHaveBeenCalledWith({ month: expected });
  });

  it('exits 1 when the importer reports a failed run', async () => {
    const failed = { success: false, message: 'CORDIS HORIZON import failed (IMPORT_FAILED)', error: 'IMPORT_FAILED' };
    runImportMock.mockResolvedValue(failed);

    const outcome = await runManualK2('2026-09');

    expect(outcome.exitCode).toBe(1);
    expect(outcome.result).toEqual(failed);
  });
});
