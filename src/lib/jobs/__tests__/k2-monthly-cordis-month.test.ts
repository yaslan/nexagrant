import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JobHelpers } from 'graphile-worker';

// A malformed payload.month must stop before the Python worker is called (NG-389 K3-1).
const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
vi.stubGlobal('fetch', fetchMock);
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert: vi.fn(async () => {}) }));

const { k2MonthlyCordisTask } = await import('../tasks/k2-monthly-cordis');

function helpersFor(): JobHelpers {
  const noop = () => {};
  return {
    job: { id: '11', attempts: 1, max_attempts: 5 } as unknown as JobHelpers['job'],
    logger: { info: noop, warn: noop, error: noop, debug: noop } as unknown as JobHelpers['logger'],
  } as unknown as JobHelpers;
}

afterEach(() => {
  fetchMock.mockClear();
});

describe('k2-monthly-cordis payload.month validation (NG-389 K3-1)', () => {
  it.each(['2026-9', '2026-13', '26-09', '2026/09', 'garbage', ''])('rejects %j before the worker is called', async (month) => {
    await expect(k2MonthlyCordisTask({ month }, helpersFor())).rejects.toThrow(/month must be YYYY-MM/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
