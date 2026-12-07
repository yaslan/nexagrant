/**
 * NG-454 bulgu 2 — every call-detail visit sent a live SEDIA request for the exact code, and a
 * `not_found` answer was never remembered. The exact lookup now keeps its answer for a short time,
 * in-flight visits share one request, and an `unavailable` answer is never kept.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  resetSediaExactLookupCache,
  SediaAdapter,
  SEDIA_EXACT_CACHE_TTL_MS,
} from '@/lib/adapters/sedia';

const CODE = 'HORIZON-CL2-2027-01-HERITAGE-03';

const hit = (identifier: string) => ({
  metadata: { identifier: [identifier], title: [`Title ${identifier}`], status: ['31094502'] },
});

function stubSedia(answer: () => Response) {
  const fetchMock = vi.fn(() => Promise.resolve(answer()));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  resetSediaExactLookupCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('SediaAdapter.findTopicByIdentifier — the answer is kept for a short time', () => {
  test('a found topic is not asked for again on the next visit', async () => {
    const fetchMock = stubSedia(() => Response.json({ totalResults: 1, results: [hit(CODE)] }));
    const adapter = new SediaAdapter();

    const first = await adapter.findTopicByIdentifier(CODE);
    const second = await adapter.findTopicByIdentifier(CODE);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first.status).toBe('found');
    expect(second).toEqual(first);
  });

  test('a not_found answer is remembered too, so a missing code is not re-asked on every page load', async () => {
    const fetchMock = stubSedia(() => Response.json({ totalResults: 0, results: [] }));
    const adapter = new SediaAdapter();

    expect(await adapter.findTopicByIdentifier(CODE)).toEqual({ status: 'not_found' });
    expect(await adapter.findTopicByIdentifier(CODE)).toEqual({ status: 'not_found' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('the code is matched without regard to case: "code" and "CODE" share one answer', async () => {
    const fetchMock = stubSedia(() => Response.json({ totalResults: 1, results: [hit(CODE)] }));
    const adapter = new SediaAdapter();

    await adapter.findTopicByIdentifier(CODE);
    const lower = await adapter.findTopicByIdentifier(CODE.toLowerCase());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lower.status === 'found' && lower.topic.identifier).toBe(CODE);
  });

  test('concurrent visits share one request instead of sending one each', async () => {
    const fetchMock = stubSedia(() => Response.json({ totalResults: 1, results: [hit(CODE)] }));
    const adapter = new SediaAdapter();

    const answers = await Promise.all([
      adapter.findTopicByIdentifier(CODE),
      adapter.findTopicByIdentifier(CODE),
      adapter.findTopicByIdentifier(CODE),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(answers.every((a) => a.status === 'found')).toBe(true);
  });

  test('an unavailable answer is never kept: the next visit asks SEDIA again and gets the topic', async () => {
    let calls = 0;
    const fetchMock = stubSedia(() => {
      calls += 1;
      return calls === 1
        ? new Response('nope', { status: 503 })
        : Response.json({ totalResults: 1, results: [hit(CODE)] });
    });
    const adapter = new SediaAdapter();

    expect((await adapter.findTopicByIdentifier(CODE)).status).toBe('unavailable');
    expect((await adapter.findTopicByIdentifier(CODE)).status).toBe('found');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('after the TTL the answer is asked for again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    const fetchMock = stubSedia(() => Response.json({ totalResults: 1, results: [hit(CODE)] }));
    const adapter = new SediaAdapter();

    await adapter.findTopicByIdentifier(CODE);
    vi.setSystemTime(new Date(Date.now() + SEDIA_EXACT_CACHE_TTL_MS - 1_000));
    await adapter.findTopicByIdentifier(CODE);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date(Date.now() + 2_000));
    await adapter.findTopicByIdentifier(CODE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('a caller with its own signal always asks SEDIA (its abort must not spread to other visits)', async () => {
    const fetchMock = stubSedia(() => Response.json({ totalResults: 1, results: [hit(CODE)] }));
    const adapter = new SediaAdapter();
    const controller = new AbortController();

    await adapter.findTopicByIdentifier(CODE, { signal: controller.signal });
    await adapter.findTopicByIdentifier(CODE, { signal: controller.signal });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
