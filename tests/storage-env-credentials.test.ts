import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The R2 credentials are read from the validated `env` (NG-487), not from process.env.
 * `hasObjectStore` is the observable result: a configured account makes an S3 client, a blank or
 * missing one does not. No credential value appears in these tests.
 */
async function loadStorage(fakeEnv: Record<string, string | undefined>) {
  vi.resetModules();
  vi.doMock('@/lib/env', () => ({ env: fakeEnv }));
  return import('@/lib/storage');
}

describe('object store credentials come from env (NG-487)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('@/lib/env');
  });

  it('builds an object store when R2_ACCOUNT_ID is set in the validated env', async () => {
    const storage = await loadStorage({
      R2_ACCOUNT_ID: 'acct-test',
      R2_ACCESS_KEY_ID: 'key-test',
      R2_SECRET_ACCESS_KEY: 'secret-test',
      R2_BUCKET: 'bucket-test',
    });
    expect(storage.hasObjectStore).toBe(true);
  });

  it('has no object store when R2_ACCOUNT_ID is unset', async () => {
    const storage = await loadStorage({ NODE_ENV: 'test' });
    expect(storage.hasObjectStore).toBe(false);
  });

  it('warns in production without a store, naming R2_ACCOUNT_ID and not any value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await loadStorage({ NODE_ENV: 'production' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('R2_ACCOUNT_ID'));
    expect(warn).toHaveBeenCalledWith(expect.not.stringContaining('secret'));
  });

  it('does not warn "not configured" in production when only the access key is blank (signature error, not unconfigured)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = await loadStorage({
      NODE_ENV: 'production',
      R2_ACCOUNT_ID: 'acct-test',
      R2_SECRET_ACCESS_KEY: 'secret-test',
    });
    expect(storage.hasObjectStore).toBe(true);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Object store is not configured'));
  });

  it('does not warn outside production', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await loadStorage({ NODE_ENV: 'development' });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Object store is not configured'));
  });
});
