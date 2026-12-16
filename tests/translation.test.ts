import { describe, it, expect, vi, afterEach } from 'vitest';

// NG-493: pin the provider to MyMemory; a DEEPL_API_KEY in .env must not route these
// tests to DeepL (the rest of env stays real).
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, env: { ...actual.env, DEEPL_API_KEY: undefined } };
});
import { translateText, translateTopicsBatch } from '../src/lib/translation';

// NG-493 (crw5 öneri 1): MyMemory is never called for real here. The fake answers in the
// real MyMemory shape ({ responseData: { translatedText }, responseStatus }).
const fakeMyMemory = vi.fn(async (input: string | URL | Request) => {
  const q = new URL(String(input)).searchParams.get('q') ?? '';
  const translated = q.includes('climate')
    ? 'Gelişmiş yapay zeka çözümleri: İklim Modellemesi ve risk tahmini'
    : `Türkçe çeviri: ${q}`;
  return new Response(
    JSON.stringify({ responseData: { translatedText: translated }, responseStatus: 200 }),
    { status: 200 }
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Translation Utility', () => {
  it('should translate common EU dictionary terms to Turkish', async () => {
    vi.stubGlobal('fetch', fakeMyMemory);
    // Not in EU_DICTIONARY, so the text goes to the service (the stub above).
    const tr = await translateText('Advanced AI solutions for climate modeling and risk forecasting', 'tr');
    expect(tr).toContain('İklim Modellemesi');
    expect(fakeMyMemory).toHaveBeenCalled();
  });

  it('should translate a batch of topics to Turkish', async () => {
    vi.stubGlobal('fetch', fakeMyMemory);
    const topics = [
      { title: 'Digital democracy and civic engagement across regions', description: 'Sample description' },
      { title: 'Quantum computing algorithms for small enterprises', description: 'Another description' }
    ];

    const { items: translated } = await translateTopicsBatch(topics, 'tr');
    expect(translated).toHaveLength(2);
    expect(translated[0]?.title).not.toEqual('Digital democracy and civic engagement across regions');
    expect(translated[1]?.title).not.toEqual('Quantum computing algorithms for small enterprises');
  });
});
