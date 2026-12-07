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
  translateTopicsBatch,
  translationQuotaPaused,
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

  test('a 5xx answer falls back to MyMemory and pauses DeepL briefly (no retry storm)', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(deeplRefused(503))
      .mockResolvedValueOnce(mymemoryOk('Sunucu yedeği'))
      .mockResolvedValueOnce(mymemoryOk('Yine yedek'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await translateText('Server error sentence falls back here', 'tr')).toBe('Sunucu yedeği');
    expect(await translateText('Server still down sentence skips deepl', 'tr')).toBe('Yine yedek');
    expect(fetchMock.mock.calls.filter((c) => isDeepl(c as unknown[]))).toHaveLength(1);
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

describe('a key with stray whitespace (B1)', () => {
  test('a padded Free key still goes to the Free host and is sent trimmed', async () => {
    envMock.DEEPL_API_KEY = `  ${FREE_KEY} \n`;
    const fetchMock = vi.fn(async () => deeplOk('Boşluklu anahtar'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await translateText('Padded key sentence must use the free host', 'tr')).toBe('Boşluklu anahtar');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api-free.deepl.com/v2/translate');
    expect((init.headers as Record<string, string>).Authorization).toBe(`DeepL-Auth-Key ${FREE_KEY}`);
  });

  test('deeplEndpoint ignores surrounding whitespace', () => {
    expect(deeplEndpoint(`${FREE_KEY}\r\n`)).toBe('https://api-free.deepl.com/v2/translate');
    expect(deeplEndpoint(`  ${PRO_KEY} `)).toBe('https://api.deepl.com/v2/translate');
  });
});

describe('a client that gives up (Ö1)', () => {
  test('an abort during the DeepL call sends no MyMemory call', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const ac = new AbortController();
    const fetchMock = vi.fn(async () => {
      ac.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await translateText('Client leaves during the deepl call', 'tr', ac.signal);

    expect(out).toBe('Client leaves during the deepl call');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.some((c) => isMyMemory(c as unknown[]))).toBe(false);
  });
});

describe('DeepL failures are visible and not retried in a storm (Ö2, Ö3)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T10:00:00Z'));
  });

  test('a 403 logs one warning without the key and pauses DeepL', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async (input: unknown) =>
      String(input).includes('deepl.com') ? deeplRefused(403) : mymemoryOk('Yedek')
    );
    vi.stubGlobal('fetch', fetchMock);

    await translateText('Rejected key sentence number one', 'tr');
    await translateText('Rejected key sentence number two', 'tr');

    expect(fetchMock.mock.calls.filter((c) => isDeepl(c as unknown[]))).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).toContain('403');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(FREE_KEY);
  });

  test('a 5xx pauses DeepL for about a minute, then DeepL is tried again', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(deeplRefused(503))
      .mockResolvedValueOnce(mymemoryOk('Y1'))
      .mockResolvedValueOnce(mymemoryOk('Y2'))
      .mockResolvedValueOnce(deeplOk('Geri geldi'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await translateText('Server error sentence at the start', 'tr')).toBe('Y1');
    vi.setSystemTime(new Date('2026-12-07T10:00:30Z'));
    expect(await translateText('Server still paused at thirty seconds', 'tr')).toBe('Y2');
    vi.setSystemTime(new Date('2026-12-07T10:01:01Z'));
    expect(await translateText('Server back after a minute passes', 'tr')).toBe('Geri geldi');
    expect(fetchMock.mock.calls.filter((c) => isDeepl(c as unknown[]))).toHaveLength(2);
  });

  test('a 429 pauses DeepL only briefly (under a minute)', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(deeplRefused(429))
      .mockResolvedValueOnce(mymemoryOk('Y1'))
      .mockResolvedValueOnce(deeplOk('Hız geçti'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await translateText('Rate limit sentence at the start', 'tr')).toBe('Y1');
    vi.setSystemTime(new Date('2026-12-07T10:01:01Z'));
    expect(await translateText('Rate limit passed after a minute', 'tr')).toBe('Hız geçti');
  });

  test('a 456 (monthly quota) keeps DeepL paused for the long pause, not a minute', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(deeplRefused(456))
      .mockResolvedValueOnce(mymemoryOk('Y1'))
      .mockResolvedValueOnce(mymemoryOk('Y2'))
      .mockResolvedValueOnce(deeplOk('Kota yenilendi'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await translateText('Quota sentence at the start', 'tr')).toBe('Y1');
    vi.setSystemTime(new Date('2026-12-07T10:01:01Z'));
    expect(await translateText('Quota still paused after a minute', 'tr')).toBe('Y2');
    expect(fetchMock.mock.calls.filter((c) => isDeepl(c as unknown[]))).toHaveLength(1);
  });
});

describe('the two pauses are independent (Ö4)', () => {
  test('a MyMemory quota pause does not stop DeepL', async () => {
    envMock.DEEPL_API_KEY = undefined;
    const first = vi.fn().mockResolvedValueOnce(new Response('quota', { status: 429 }));
    vi.stubGlobal('fetch', first);
    await translateText('MyMemory gets refused for quota here', 'tr');
    expect(translationQuotaPaused()).toBe(true);

    envMock.DEEPL_API_KEY = FREE_KEY;
    const second = vi.fn(async () => deeplOk('DeepL çalıştı'));
    vi.stubGlobal('fetch', second);
    expect(await translateText('DeepL still works while mymemory is paused', 'tr')).toBe('DeepL çalıştı');
  });

  test('when DeepL and MyMemory both fail, the text is counted as untranslated', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const fetchMock = vi.fn(async (input: unknown) =>
      String(input).includes('deepl.com') ? deeplRefused(403) : new Response('err', { status: 500 })
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await translateTopicsBatch([{ title: 'Both services fail for this title' }], 'tr');

    expect(result.untranslated).toBe(1);
    expect(result.items[0]?.title).toBe('Both services fail for this title');
  });
});

describe('a swallowed DeepL network error is logged without the key (NG-493 crw5)', () => {
  test('a rejected fetch logs one warning with the error type and no key', async () => {
    envMock.DEEPL_API_KEY = FREE_KEY;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError(`fetch failed for ${FREE_KEY}`))
      .mockResolvedValueOnce(mymemoryOk('Log yedeği'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await translateText('Network error log sentence for warn', 'tr')).toBe('Log yedeği');

    expect(warn).toHaveBeenCalledTimes(1);
    const line = JSON.stringify(warn.mock.calls);
    expect(line).toContain('TypeError');
    expect(line).toContain('deepl');
    expect(line).not.toContain(FREE_KEY);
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
