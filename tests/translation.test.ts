import { describe, it, expect, vi } from 'vitest';

// NG-493: pin the provider to MyMemory; a DEEPL_API_KEY in .env must not route these
// tests to DeepL (the rest of env stays real).
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, env: { ...actual.env, DEEPL_API_KEY: undefined } };
});
import { translateText, translateTopicsBatch } from '../src/lib/translation';

describe('Translation Utility', () => {
  it('should translate common EU dictionary terms to Turkish', async () => {
    const tr = await translateText('Advanced AI solutions for climate modeling', 'tr');
    expect(tr).toContain('İklim Modellemesi');
  });

  it('should translate a batch of topics to Turkish', async () => {
    const topics = [
      { title: 'Digital democracy and civic engagement', description: 'Sample description' },
      { title: 'Quantum computing algorithms for SMEs', description: 'Another description' }
    ];

    const { items: translated } = await translateTopicsBatch(topics, 'tr');
    expect(translated).toHaveLength(2);
    expect(translated[0]?.title).not.toEqual('Digital democracy and civic engagement');
    expect(translated[1]?.title).not.toEqual('Quantum computing algorithms for SMEs');
  });
});
