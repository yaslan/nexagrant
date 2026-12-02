import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JobHelpers } from 'graphile-worker';

// A malformed payload.month must stop before the HORIZON import starts (NG-389 K3-1).
// NG-403: it is a reported failure (`success: false`, logged, not retried), not a throw.
// The Python worker is not called on this path either; fetch is watched to show it.
const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
vi.stubGlobal('fetch', fetchMock);
const runCordisImportMock = vi.fn();
vi.mock('@/lib/k2-cordis/importer', () => ({
  runCordisImport: (...args: unknown[]) => runCordisImportMock(...args),
}));
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert: vi.fn(async () => {}) }));
vi.mock('@/lib/db', () => ({ prisma: {} }));
vi.mock('@/lib/k2-cordis/raw-fetch', () => ({
  recordRawFetch: vi.fn(async () => ({ status: 'recorded' })),
}));

const { k2MonthlyCordisTask } = await import('../tasks/k2-monthly-cordis');

const warn = vi.fn();
function helpersFor(): JobHelpers {
  const noop = () => {};
  return {
    job: { id: '11', attempts: 1, max_attempts: 5 } as unknown as JobHelpers['job'],
    logger: { info: noop, warn, error: noop, debug: noop } as unknown as JobHelpers['logger'],
  } as unknown as JobHelpers;
}

afterEach(() => {
  fetchMock.mockClear();
  runCordisImportMock.mockReset();
  warn.mockClear();
});

describe('k2-monthly-cordis payload.month validation (NG-389 K3-1, NG-403)', () => {
  it.each(['2026-9', '2026-13', '26-09', '2026/09', 'garbage', '', 9, null, ['2026-09'], {}])(
    'refuses %j as a reported failure before the HORIZON import starts',
    async (month) => {
      await expect(k2MonthlyCordisTask({ month }, helpersFor())).resolves.toBeUndefined();
      expect(runCordisImportMock).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('reported failure'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('YYYY-MM'));
    }
  );
});
