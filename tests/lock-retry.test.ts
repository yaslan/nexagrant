import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLockTimeout, LOCK_RETRY_ATTEMPTS, retryLockTimeouts } from '../scripts/lock-retry';

/** NG-620: each rule of the rls:verify retry (NG-617) has a test that fails when the rule is removed. */
const pgError = (code: string): Error => Object.assign(new Error(`pg ${code}`), { code });

describe('retryLockTimeouts', () => {
  const out = { failures: [] as string[], checks: [] as string[] };
  beforeEach(() => {
    out.failures = ['önceki bulgu'];
    out.checks = ['önceki kontrol'];
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('is red after the last attempt, and does not try once more', async () => {
    const attempt = vi.fn(async () => {
      throw pgError('55P03');
    });
    await retryLockTimeouts('ölçüm', out, attempt, '10s');
    expect(attempt).toHaveBeenCalledTimes(LOCK_RETRY_ATTEMPTS);
    expect(out.failures).toHaveLength(2);
    expect(out.failures[1]).toMatch(/^ölçüm: 5 denemenin hepsinde .*10s.*KANITLANMADI/);
  });

  it('drops what a timed-out attempt added and keeps what was there before', async () => {
    let n = 0;
    await retryLockTimeouts('ölçüm', out, async () => {
      n += 1;
      out.failures.push(`bulgu ${n}`);
      out.checks.push(`kontrol ${n}`);
      if (n < 3) throw pgError('55P03');
    }, '10s');
    expect(out.failures).toEqual(['önceki bulgu', 'bulgu 3']);
    expect(out.checks).toEqual(['önceki kontrol', 'kontrol 3']);
  });

  it('never repeats an attempt that completed with a finding', async () => {
    const attempt = vi.fn(async () => {
      out.failures.push('sızıntı');
    });
    await retryLockTimeouts('ölçüm', out, attempt, '10s');
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(out.failures).toEqual(['önceki bulgu', 'sızıntı']);
  });

  // 40P01 deadlock, 40001 serialization, 57014 cancel, 42501 privilege; and an error with no code.
  it.each(['40P01', '40001', '57014', '42501', undefined])('throws %s on the first attempt', async (code) => {
    const error = code ? pgError(code) : new Error('lock timeout');
    const attempt = vi.fn(async () => {
      throw error;
    });
    await expect(retryLockTimeouts('ölçüm', out, attempt, '10s')).rejects.toBe(error);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(isLockTimeout(error)).toBe(false);
  });
});
