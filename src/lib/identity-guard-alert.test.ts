import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  alertIdentityWriteRefused,
  IDENTITY_REFUSAL_ALERT_TEXT,
  IDENTITY_REFUSAL_DEDUPE_KEY,
} from './identity-guard-alert';

const GUARD_ERROR = { code: '42501' };

describe('alertIdentityWriteRefused (NG-126 O-2)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('records one SystemAlert for a guard refusal, with the generalised text', async () => {
    const record = vi.fn().mockResolvedValue({ status: 'recorded', id: 'a1' });
    const recorded = await alertIdentityWriteRefused(GUARD_ERROR, 'google', record);
    expect(recorded).toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith({
      level: 'error',
      source: 'identity-guard',
      message: IDENTITY_REFUSAL_ALERT_TEXT,
      meta: { provider: 'google' },
      dedupeKey: IDENTITY_REFUSAL_DEDUPE_KEY,
    });
  });

  it('the alert text names both causes (guard or grant), not only the trigger', () => {
    expect(IDENTITY_REFUSAL_ALERT_TEXT).toContain('kimlik tablosu yazımı reddedildi');
    expect(IDENTITY_REFUSAL_ALERT_TEXT).toContain('guard veya izin');
  });

  it('does not record anything for an unrelated database error', async () => {
    const record = vi.fn();
    expect(await alertIdentityWriteRefused({ code: 'P2002' }, 'google', record)).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });

  it('never throws when the alert write itself fails, and logs no error message', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const record = vi
      .fn()
      .mockRejectedValue(new Error('connect failed: postgresql://user:secret@host/db'));
    await expect(alertIdentityWriteRefused(GUARD_ERROR, 'google', record)).resolves.toBe(false);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).not.toContain('secret');
  });

  it('does not throw when recordAlert itself throws synchronously', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const record = vi.fn(() => {
      throw new Error('boom');
    }) as unknown as Parameters<typeof alertIdentityWriteRefused>[2];
    await expect(alertIdentityWriteRefused(GUARD_ERROR, 'google', record)).resolves.toBe(false);
  });
});
