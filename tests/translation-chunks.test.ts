/**
 * NG-486: descriptions of 500+ characters used to skip translation entirely
 * (`length < 500`). They are now split into pieces, translated in order, and
 * joined; each piece is cached; a per-description character cap bounds the cost.
 */
import { describe, test, expect, vi, afterEach, beforeEach } from 'vitest';

// NG-493: these tests exercise the MyMemory path. A DEEPL_API_KEY in .env must not
// switch them to DeepL, so the key is pinned to empty here (the rest of env is real).
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, env: { ...actual.env, DEEPL_API_KEY: undefined } };
});
import {
  splitForTranslation,
  translateTopicsBatch,
  translationStats,
  resetTranslationQuotaPause,
  TRANSLATION_CHUNK_MAX_CHARS,
  TRANSLATION_DESCRIPTION_MAX_CHARS,
  TRANSLATION_BATCH_MAX_CHARS,
} from '@/lib/translation';

beforeEach(() => {
  resetTranslationQuotaPause();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Echo service: answers `tr:<query>` so the output shows which piece went out. */
function echoFetch() {
  return vi.fn(async (url: string) => {
    const q = new URL(url).searchParams.get('q') ?? '';
    return new Response(JSON.stringify({ responseData: { translatedText: `tr:${q}` } }), { status: 200 });
  });
}

const sentence = (n: number) => `Sentence number ${n} describes one concrete part of the call in plain words.`;

describe('splitForTranslation', () => {
  test('keeps a short text in one piece', () => {
    expect(splitForTranslation('Short one. Short two.', 400)).toEqual(['Short one. Short two.']);
  });

  test('every piece stays within the limit and joining gives back all the words', () => {
    const text = Array.from({ length: 30 }, (_, i) => sentence(i)).join(' ');
    const pieces = splitForTranslation(text, 400);
    expect(pieces.length).toBeGreaterThan(1);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(400);
    expect(pieces.join(' ').split(/\s+/)).toEqual(text.split(/\s+/));
  });

  test('keeps the order of sentences', () => {
    const text = Array.from({ length: 20 }, (_, i) => sentence(i)).join(' ');
    const joined = splitForTranslation(text, 300).join(' ');
    const idx = Array.from({ length: 20 }, (_, i) => joined.indexOf(`number ${i} `));
    expect(idx).toEqual([...idx].sort((a, b) => a - b));
  });

  test('cuts a single over-long sentence at word boundaries', () => {
    const longSentence = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ') + '.';
    const pieces = splitForTranslation(longSentence, 120);
    for (const p of pieces) {
      expect(p.length).toBeLessThanOrEqual(120);
      expect(p.length).toBeGreaterThan(0);
    }
    expect(pieces.join(' ')).toBe(longSentence);
  });

  test('the default chunk size is under MyMemory\'s 500-char query limit', () => {
    expect(TRANSLATION_CHUNK_MAX_CHARS).toBeLessThan(500);
  });
});

describe('translateTopicsBatch with long descriptions', () => {
  test('a 1200-character description is translated, not skipped, and stays in order', async () => {
    const fetchMock = echoFetch();
    vi.stubGlobal('fetch', fetchMock);

    const description = Array.from({ length: 16 }, (_, i) => sentence(i)).join(' ');
    expect(description.length).toBeGreaterThan(1000);

    const out = await translateTopicsBatch([{ title: 'long desc title one', description }], 'tr');

    expect(out.untranslated).toBe(0);
    expect(out.overBudget).toBe(0);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    const result = out.items[0]!.description!;
    expect(result.startsWith('tr:')).toBe(true);
    // Piece order is preserved: sentence 0 comes before sentence 11 in the result.
    expect(result.indexOf('number 0 ')).toBeLessThan(result.indexOf('number 11 '));
    expect(result).toContain('number 11 ');
  });

  test('a second request for the same description answers from the cache, with no new calls', async () => {
    const fetchMock = echoFetch();
    vi.stubGlobal('fetch', fetchMock);
    const description = Array.from({ length: 8 }, (_, i) => `Cache test sentence ${i} ${'x'.repeat(90)}.`).join(' ');

    const first = await translateTopicsBatch([{ title: 'cache title NG486', description }], 'tr');
    const callsAfterFirst = fetchMock.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(1);

    const second = await translateTopicsBatch([{ title: 'cache title NG486', description }], 'tr');
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst);
    expect(second.items[0]!.description).toBe(first.items[0]!.description);
  });

  test('the per-description cap keeps the rest in English and reports it as overBudget', async () => {
    const fetchMock = echoFetch();
    vi.stubGlobal('fetch', fetchMock);
    const description = Array.from({ length: 40 }, (_, i) => sentence(i)).join(' ');

    const out = await translateTopicsBatch(
      [{ title: 'budget title NG486', description }],
      'tr',
      undefined,
      { chunkMaxChars: 200, descriptionMaxChars: 600 }
    );

    expect(out.overBudget).toBeGreaterThan(0);
    // Sent source characters of the description stay at or under the cap (the title call is not counted).
    const sent = fetchMock.mock.calls.reduce((sum, [u]) => {
      const q = new URL(u as string).searchParams.get('q') ?? '';
      return q.startsWith('Sentence') ? sum + q.length : sum;
    }, 0);
    expect(sent).toBeLessThanOrEqual(600);
    // The kept remainder is the original English tail.
    expect(out.items[0]!.description!.endsWith(sentence(39))).toBe(true);
  });

  test('a piece refused by the service is kept in English and counted as untranslated', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const q = new URL(url).searchParams.get('q') ?? '';
        if (q.includes('refused piece')) return new Response('', { status: 500 });
        return new Response(JSON.stringify({ responseData: { translatedText: `tr:${q}` } }), { status: 200 });
      })
    );
    const description = `Opening sentence ${'a'.repeat(300)}. This is the refused piece. ${'b'.repeat(300)} closing.`;

    const out = await translateTopicsBatch([{ title: 'refuse title NG486', description }], 'tr');

    expect(out.untranslated).toBeGreaterThan(0);
    expect(out.items[0]!.description).toContain('refused piece');
  });

  test('a batch never sends more uncached source characters than its budget; the rest stays English and is overBudget', async () => {
    const fetchMock = echoFetch();
    vi.stubGlobal('fetch', fetchMock);
    const topics = Array.from({ length: 10 }, (_, i) => ({
      title: `budget batch topic ${i} NG486`,
      description: `Batch budget description number ${i} is short and plain.`,
    }));

    const out = await translateTopicsBatch(topics, 'tr', undefined, { batchMaxChars: 300 });

    expect(out.overBudget).toBeGreaterThan(0);
    const sent = fetchMock.mock.calls.reduce((sum, [u]) => sum + (new URL(u as string).searchParams.get('q') ?? '').length, 0);
    expect(sent).toBeLessThanOrEqual(300);
    // Order is kept: the first topic is translated, the last one keeps its English description.
    expect(out.items[0]!.description!.startsWith('tr:')).toBe(true);
    expect(out.items[9]!.description).toBe(topics[9]!.description);
  });

  test('a piece answered from the cache costs nothing against the batch budget', async () => {
    const fetchMock = echoFetch();
    vi.stubGlobal('fetch', fetchMock);
    const topic = { title: 'cached budget title NG486', description: 'Cached budget description, sent once already.' };
    await translateTopicsBatch([topic], 'tr');
    const callsBefore = fetchMock.mock.calls.length;

    const again = await translateTopicsBatch([topic], 'tr', undefined, { batchMaxChars: 5 });

    expect(fetchMock.mock.calls.length).toBe(callsBefore);
    expect(again.overBudget).toBe(0);
    expect(again.items[0]!.description!.startsWith('tr:')).toBe(true);
  });

  test('the same piece asked by two batches at once goes out only once', async () => {
    const fetchMock = echoFetch();
    vi.stubGlobal('fetch', fetchMock);
    const description = 'Shared description piece that two topics both carry.';

    const [a, b] = await Promise.all([
      translateTopicsBatch([{ title: 'dedupe title A NG486', description }], 'tr'),
      translateTopicsBatch([{ title: 'dedupe title B NG486', description }], 'tr'),
    ]);

    const pieceCalls = fetchMock.mock.calls.filter(
      ([u]) => new URL(u as string).searchParams.get('q') === description
    );
    expect(pieceCalls.length).toBe(1);
    expect(a.items[0]!.description).toBe(b.items[0]!.description);
    expect(a.items[0]!.description!.startsWith('tr:')).toBe(true);
  });

  test('the batch budget default is at least one full description', () => {
    expect(TRANSLATION_BATCH_MAX_CHARS).toBeGreaterThanOrEqual(TRANSLATION_DESCRIPTION_MAX_CHARS);
  });

  test('defaults match the exported constants', () => {
    expect(TRANSLATION_DESCRIPTION_MAX_CHARS).toBeGreaterThan(TRANSLATION_CHUNK_MAX_CHARS);
    expect(translationStats().active).toBe(0);
  });
});
