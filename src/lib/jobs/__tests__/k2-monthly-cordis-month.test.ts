import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JobHelpers } from 'graphile-worker';

// A malformed payload.month must stop before the Python worker is called (NG-389 K3-1).
// NG-403: it is a reported failure (`success: false`, logged, not retried), not a throw.
const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
vi.stubGlobal('fetch', fetchMock);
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
  warn.mockClear();
});

describe('k2-monthly-cordis payload.month validation (NG-389 K3-1, NG-403)', () => {
  it.each(['2026-9', '2026-13', '26-09', '2026/09', 'garbage', '', 9, null])(
    'refuses %j as a reported failure before the worker is called',
    async (month) => {
      await expect(k2MonthlyCordisTask({ month }, helpersFor())).resolves.toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('reported failure'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('YYYY-MM'));
    }
  );
});
