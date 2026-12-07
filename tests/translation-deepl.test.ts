/**
 * NG-493: DeepL API Free as the first translation provider. `fetch` is stubbed, so no
 * real service is called. The key lives in a mocked `env`, so each test sets it.
 * Covered: the DeepL request shape, endpoint choice (Free vs Pro), the fallback to
 * MyMemory on refusal and failure, the DeepL pause after 456, and a key that never
 * reaches a log line or a thrown message.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const envMock = vi.hoisted(() => ({ DEEPL_API_KEY: undefined as string | undefined }));
vi.mock('@/lib/env', () => ({ env: envMock }));

import {
  deeplEndpoint,
  resetDeeplPause,
  resetTranslationQuotaPause,
  translateText,
} from '@/lib/translation';

const FREE_KEY = 'test-free-key-0000:fx';
const PRO_KEY = 'test-pro-key-0000';

const deeplOk = (text: string) =>
  new Response(JSON.stringify({ translations: [{ detected_source_language: 'EN', text }] }), { status: 200 });
const deeplRefused = (status: number) => new Response('refused', { status });
const mymemoryOk = (text: string) =>
  new Response(JSON.stringify({ responseData: { translatedText: text } }), { status: 200 });

const urlOf = (call: unknown[]): string => String(call[0]);
const isDeepl = (call: unknown[]) => urlOf(call).includes('deepl.com');
const isMyMemory = (call: unknown[]) => urlOf(call).includes('mymemory.translated.net');

beforeEach(() => {
  envMock.DEEPL_API_KEY = undefined;
  resetDeeplPause();
  resetTranslationQuotaPause();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('deeplEndpoint', () => {
  test('a Free key (ends in :fx) goes to the Free host', () => {
    expect(deeplEndpoint(FREE_KEY)).toBe('https://api-free.deepl.com/v2/translate');
  });

  test('any other key goes to the Pro host', () => {
    expect(deeplEndpoint(PRO_KEY)).toBe('https://api.deepl.com/v2/translate');
  });
});

describe('translateText with a DeepL key', () => {
  test('calls DeepL with the key in the header, EN to TR, and returns its text', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const fetchMock = vi.fn(async () => deeplOk('Dijital demokrasi testi'));
    vi.stubGlobal('fetch', fetchMock);

    const out = await translateText('Digital democracy test sentence one', 'tr');

    expect(out).toBe('Dijital demokrasi testi');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api-free.deepl.com/v2/translate');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe(`DeepL-Auth-Key ${FREE_KEY}`);
    const body = init.body as URLSearchParams;
    expect(body.get('text')).toBe('Digital democracy test sentence one');
    expect(body.get('source_lang')).toBe('EN');
    expect(body.get('target_lang')).toBe('TR');
  });

  test('a Pro key is sent to the Pro host', async () => {
    envMock.DEEPL_API_KEY = PRO_KEY;
    const fetchMock = vi.fn(async () => deeplOk('Pro çeviri'));
    vi.stubGlobal('fetch', fetchMock);

    await translateText('Pro key sentence for the host test', 'tr');

    expect(urlOf(fetchMock.mock.calls[0] as unknown[])).toBe('https://api.deepl.com/v2/translate');
  });

  test('the key never appears in the URL of any call', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const fetchMock = vi.fn().mockResolvedValueOnce(deeplRefused(403)).mockResolvedValueOnce(mymemoryOk('Yedek'));
    vi.stubGlobal('fetch', fetchMock);

    await translateText('No key in url sentence for the call', 'tr');

    for (const call of fetchMock.mock.calls) {
      expect(urlOf(call as unknown[])).not.toContain(FREE_KEY);
    }
  });
});

describe('translateText without a DeepL key', () => {
  test('goes straight to MyMemory and never calls DeepL', async () => {
    const fetchMock = vi.fn(async () => mymemoryOk('Yalnız MyMemory'));
    vi.stubGlobal('fetch', fetchMock);

    const out = await translateText('Only mymemory sentence for the no key path', 'tr');

    expect(out).toBe('Yalnız MyMemory');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(isMyMemory(fetchMock.mock.calls[0] as unknown[])).toBe(true);
    expect(fetchMock.mock.calls.some((c) => isDeepl(c as unknown[]))).toBe(false);
  });
});

describe('DeepL fallback to MyMemory', () => {
  test('a 456 (quota) answer falls back to MyMemory for the same text', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(deeplRefused(456))
      .mockResolvedValueOnce(mymemoryOk('MyMemory yedeği'));
    vi.stubGlobal('fetch', fetchMock);

    const out = await translateText('Quota refused sentence falls back here', 'tr');

    expect(out).toBe('MyMemory yedeği');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(isDeepl(fetchMock.mock.calls[0] as unknown[])).toBe(true);
    expect(isMyMemory(fetchMock.mock.calls[1] as unknown[])).toBe(true);
  });

  test('after a 456, DeepL is paused: the next text goes to MyMemory without a DeepL call', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(deeplRefused(456))
      .mockResolvedValueOnce(mymemoryOk('Birinci'))
      .mockResolvedValueOnce(mymemoryOk('İkinci'));
    vi.stubGlobal('fetch', fetchMock);

    await translateText('First paused sentence hits the quota answer', 'tr');
    const second = await translateText('Second paused sentence skips deepl now', 'tr');

    expect(second).toBe('İkinci');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const deeplCalls = fetchMock.mock.calls.filter((c) => isDeepl(c as unknown[]));
    expect(deeplCalls).toHaveLength(1);
  });

  test('a 429 also falls back to MyMemory', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(deeplRefused(429))
      .mockResolvedValueOnce(mymemoryOk('Rate yedeği'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await translateText('Rate limited sentence falls back too', 'tr')).toBe('Rate yedeği');
  });

  test('a 5xx answer falls back to MyMemory without pausing DeepL', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(deeplRefused(503))
      .mockResolvedValueOnce(mymemoryOk('Sunucu yedeği'))
      .mockResolvedValueOnce(deeplOk('DeepL geri geldi'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await translateText('Server error sentence falls back here', 'tr')).toBe('Sunucu yedeği');
    expect(await translateText('Server recovered sentence goes to deepl', 'tr')).toBe('DeepL geri geldi');
    expect(fetchMock.mock.calls.filter((c) => isDeepl(c as unknown[]))).toHaveLength(2);
  });

  test('a network error falls back to MyMemory', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(mymemoryOk('Ağ yedeği'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await translateText('Network failure sentence falls back here', 'tr')).toBe('Ağ yedeği');
  });

  test('a DeepL answer with no text falls back to MyMemory', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ translations: [] }), { status: 200 }))
      .mockResolvedValueOnce(mymemoryOk('Boş yanıt yedeği'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await translateText('Empty deepl answer falls back to mymemory', 'tr')).toBe('Boş yanıt yedeği');
  });
});

describe('the key never leaks', () => {
  test('no console output and no thrown message contains the key, even when DeepL fails with it in the error', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const logSpies = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
    ];
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error(`socket closed while using ${FREE_KEY}`))
      .mockResolvedValueOnce(mymemoryOk('Sızıntı yok'));
    vi.stubGlobal('fetch', fetchMock);

    const out = await translateText('Leak check sentence with a failing deepl call', 'tr');

    expect(out).toBe('Sızıntı yok');
    for (const spy of logSpies) {
      for (const call of spy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(FREE_KEY);
      }
    }
  });
});
