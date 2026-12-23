// @vitest-environment jsdom
/**
 * NG-618 — a consent save answered `503 busy` is sent once more, and only then. The last stored
 * row is the valid choice, so an older choice is never sent after a newer one. No database:
 * the endpoint is a mock that "stores a row" when it answers 201.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONSENT_RETRY_JITTER_MS,
  CONSENT_RETRY_MIN_MS,
  CONSENT_STORAGE_KEY,
  CONSENT_VISITOR_ID_STORAGE_KEY,
  type CookieChoice,
  hasAnalyticsConsent,
  saveConsent,
} from '@/lib/cookie-consent';

type Answer = () => Promise<Response>;
const json = (status: number, body: unknown): Answer => async () => new Response(JSON.stringify(body), { status });
const busy = json(503, { error: 'busy' });
const created = json(201, { ok: true });
const networkError: Answer = async () => {
  throw new TypeError('Failed to fetch');
};

let answers: Answer[] = [];
let sent: { choice: CookieChoice; visitorId: string }[] = [];
let rows: CookieChoice[] = [];
const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as { choice: CookieChoice; visitorId: string };
  sent.push(body);
  const response = await (answers.shift() ?? created)();
  if (response.status === 201) rows.push(body.choice);
  return response;
});
const choices = () => sent.map((s) => s.choice);

function installLocalStorage(): void {
  const entries = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return entries.size;
    },
    clear: () => entries.clear(),
    getItem: (key: string) => entries.get(key) ?? null,
    key: (index: number) => Array.from(entries.keys())[index] ?? null,
    removeItem: (key: string) => void entries.delete(key),
    setItem: (key: string, value: string) => void entries.set(key, String(value)),
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
}
installLocalStorage();

const save = (choice: 'accept_all' | 'reject_all') => {
  const on = choice === 'accept_all';
  saveConsent({ analytics: on, marketing: on }, choice, 'tr');
};
/** Longer than any single wait: a second or third retry would show up. */
const settle = () => vi.advanceTimersByTimeAsync(10 * (CONSENT_RETRY_MIN_MS + CONSENT_RETRY_JITTER_MS));
/** Lets the first answer be read without reaching the shortest wait. */
const firstAnswer = () => vi.advanceTimersByTimeAsync(CONSENT_RETRY_MIN_MS - 1);

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  answers = [];
  sent = [];
  rows = [];
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe.each(['accept_all', 'reject_all'] as const)('busy retry: %s (NG-618)', (choice) => {
  const other = choice === 'accept_all' ? 'reject_all' : 'accept_all';

  it('503 → 201: the same body is sent twice, one row', async () => {
    answers = [busy, created];
    save(choice);
    await settle();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(rows).toEqual([choice]);
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: 'POST', keepalive: true, credentials: 'omit' });
  });

  it('503 → 503: two requests, then it stops', async () => {
    answers = [busy, busy, created];
    save(choice);
    await settle();
    expect(sent).toHaveLength(2);
    expect(rows).toEqual([]);
  });

  it.each<[string, Answer]>([
    ['201', created],
    ['400', json(400, { error: 'invalid' })],
    ['429', json(429, { error: 'rate_limited' })],
    ['500', json(500, { error: 'server' })],
    ['500 that says busy', json(500, { error: 'busy' })],
    ['503 without our busy body', json(503, { error: 'unavailable' })],
    ['503 with an HTML body', async () => new Response('<html></html>', { status: 503 })],
    ['network error', networkError],
  ])('%s: one request', async (_name, answer) => {
    answers = [answer];
    save(choice);
    await settle();
    expect(sent).toHaveLength(1);
  });

  it('503 → network error: two requests, then it stops', async () => {
    answers = [busy, networkError];
    save(choice);
    await settle();
    expect(sent).toHaveLength(2);
  });

  it('a newer choice in this page during the wait: the older one is not sent again', async () => {
    answers = [busy, created];
    save(choice);
    await firstAnswer();
    save(other);
    await settle();
    expect(choices()).toEqual([choice, other]);
    expect(rows).toEqual([other]);
  });

  it('a newer choice before the busy answer arrives: the older one is not sent again', async () => {
    let answerFirst: (r: Response) => void = () => undefined;
    answers = [() => new Promise<Response>((resolve) => (answerFirst = resolve)), created];
    save(choice);
    save(other);
    answerFirst(await busy());
    await settle();
    expect(choices()).toEqual([choice, other]);
  });

  it('the same choice saved again within one millisecond: only the newer save is retried', async () => {
    answers = [busy, busy, created];
    save(choice);
    save(choice);
    await settle();
    expect(sent).toHaveLength(3);
    expect(rows).toEqual([choice]);
  });

  it('a newer choice in another tab during the wait: the older one is not sent again', async () => {
    answers = [busy, created];
    save(choice);
    await firstAnswer();
    // Another tab shares the storage, not this module's counter.
    window.localStorage.setItem(CONSENT_STORAGE_KEY, JSON.stringify({ level: 'custom', time: new Date().toISOString() }));
    await settle();
    expect(sent).toHaveLength(1);
  });

  it('the browser-side choice holds at once and the retry adds no storage key', async () => {
    answers = [busy, busy];
    save(choice);
    expect(hasAnalyticsConsent()).toBe(choice === 'accept_all');
    await settle();
    expect(hasAnalyticsConsent()).toBe(choice === 'accept_all');
    const keys = Array.from({ length: window.localStorage.length }, (_, i) => window.localStorage.key(i));
    expect(keys.sort()).toEqual([CONSENT_STORAGE_KEY, CONSENT_VISITOR_ID_STORAGE_KEY].sort());
  });
});

describe('the wait before the retry (NG-618)', () => {
  it.each([
    [0, CONSENT_RETRY_MIN_MS],
    [0.5, CONSENT_RETRY_MIN_MS + CONSENT_RETRY_JITTER_MS / 2],
  ])('Math.random() = %d → %d ms', async (random, wait) => {
    vi.spyOn(Math, 'random').mockReturnValue(random);
    answers = [busy, created];
    save('accept_all');
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(2);
  });
});
