/**
 * NG-493 B1: a `DEEPL_API_KEY` pasted with a trailing space or newline is trimmed by the
 * env schema, so the `:fx` check and the Free host see the real key.
 */
import { describe, test, expect, vi, afterEach } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('DEEPL_API_KEY in the env schema (B1)', () => {
  test('surrounding spaces and a line break are trimmed away', async () => {
    vi.stubEnv('DEEPL_API_KEY', '  test-free-key-0000:fx \r\n');
    vi.resetModules();
    const { env } = await import('@/lib/env');
    expect(env.DEEPL_API_KEY).toBe('test-free-key-0000:fx');
  });

  test('a blank value is unset', async () => {
    vi.stubEnv('DEEPL_API_KEY', '   ');
    vi.resetModules();
    const { env } = await import('@/lib/env');
    expect(env.DEEPL_API_KEY).toBeUndefined();
  });
});
