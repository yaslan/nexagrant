/** NG-639 — retry of the K1 source fetches: three tries, growing waits, no retry of a refused request. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const alertCreate = vi.hoisted(() => vi.fn(async () => ({ id: 'a1' })));
vi.mock('@/lib/db', () => ({ prisma: { systemAlert: { create: alertCreate } } }));

import type { AdapterResult } from './schemas/common';
import { SediaAdapter } from './sedia';
import { EurostarsAdapter } from './eurostars';
import { TubitakAdapter } from './tubitak';
import { K1_FETCH_RETRY, UpstreamHttpError, withFetchRetry } from './fetch-retry';

const answer = (status: number, body: unknown = '') => ({
  ok: status < 400,
  status,
  statusText: `S${status}`,
  json: async () => body,
  text: async () => String(body),
});
const EMPTY_SEDIA = { totalResults: 0, pageNumber: 1, pageSize: 100, results: [] };

beforeEach(() => {
  vi.useFakeTimers();
  alertCreate.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Runs `p` to its end on fake time and returns [result, ms waited]. */
async function settle<T>(p: Promise<T>): Promise<[T, number]> {
  const start = Date.now();
  await vi.runAllTimersAsync();
  return [await p, Date.now() - start];
}

describe('withFetchRetry', () => {
  it('K1 tries three times and waits longer each time', async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error('one')).mockRejectedValueOnce(new Error('two')).mockResolvedValue('ok');
    const [result, waited] = await settle(withFetchRetry('t', run, K1_FETCH_RETRY));
    expect(result).toBe('ok');
    expect(run).toHaveBeenCalledTimes(3);
    expect(waited).toBe(25_000);
    expect(K1_FETCH_RETRY.backoffMs[1]).toBeGreaterThan(K1_FETCH_RETRY.backoffMs[0]);
  });

  it('gives up after the last try with the last error', async () => {
    const run = vi.fn().mockRejectedValue(new Error('down'));
    const [error] = await settle(withFetchRetry('t', run, K1_FETCH_RETRY).catch((e: unknown) => e));
    expect(error).toMatchObject({ message: 'down' });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it.each([
    [404, 1],
    [403, 1],
    [408, 3],
    [429, 3],
    [503, 3],
  ])('HTTP %i is tried %i time(s)', async (status, tries) => {
    const run = vi.fn().mockRejectedValue(new UpstreamHttpError(status, 'x'));
    await settle(withFetchRetry('t', run, K1_FETCH_RETRY).catch(() => undefined));
    expect(run).toHaveBeenCalledTimes(tries);
  });

  it('without options there is one try, and an aborted caller is not retried', async () => {
    const run = vi.fn().mockRejectedValue(new Error('down'));
    await settle(withFetchRetry('t', run).catch(() => undefined));
    expect(run).toHaveBeenCalledTimes(1);
    await settle(withFetchRetry('t', run, K1_FETCH_RETRY, AbortSignal.abort()).catch(() => undefined));
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('the three K1 sources', () => {
  type Run = () => Promise<Pick<AdapterResult<unknown>, 'status' | 'topicsProcessed' | 'reason'>>;
  const SOURCES: [string, unknown, Run][] = [
    ['sedia', EMPTY_SEDIA, () => new SediaAdapter().fetchSediaTopics(K1_FETCH_RETRY)],
    ['eurostars', '<html></html>', () => new EurostarsAdapter().fetchEurostarsTopics(K1_FETCH_RETRY)],
    ['tubitak', '<html></html>', () => new TubitakAdapter().fetchTubitakTopics(K1_FETCH_RETRY)],
  ];

  it.each(SOURCES)('%s: two failures, then an answer → ok, no failure alert', async (_name, body, run) => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(answer(503))
      .mockResolvedValue(answer(200, body));
    vi.stubGlobal('fetch', fetchMock);
    const [result] = await settle(run());
    expect(result.status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const messages = JSON.stringify(alertCreate.mock.calls);
    expect(messages).not.toContain('ailed to fetch');
  });

  it.each(SOURCES)('%s: three failures → error, reported once', async (_name, _body, run) => {
    const fetchMock = vi.fn().mockResolvedValue(answer(503));
    vi.stubGlobal('fetch', fetchMock);
    const [result] = await settle(run());
    expect(result).toMatchObject({ status: 'error', topicsProcessed: 0 });
    expect(result.reason).toContain('503');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('the calls page keeps its single SEDIA try', async () => {
    const fetchMock = vi.fn().mockResolvedValue(answer(503));
    vi.stubGlobal('fetch', fetchMock);
    const [result] = await settle(new SediaAdapter().searchSedia({ maxPages: 1 }));
    expect(result.errors).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
