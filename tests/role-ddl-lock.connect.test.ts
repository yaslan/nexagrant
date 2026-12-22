import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withRoleDdlLock } from '../scripts/role-ddl-lock';

/**
 * NG-606 — withRoleDdlLock must not leak its lock client when connect() fails.
 *
 * Before this fix `lock.connect()` ran outside the `try`, so a failed connect skipped the `finally`
 * and `lock.end()` was never called. This needs no database: port 1 on loopback refuses at once.
 */
describe('withRoleDdlLock when the lock connection cannot be opened', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects, does not run fn, and still closes the lock client', async () => {
    const end = vi.spyOn(pg.Client.prototype, 'end');
    const fn = vi.fn(async () => 'ran');

    await expect(withRoleDdlLock('postgresql://fabrika:fabrika@127.0.0.1:1/fabrika', fn)).rejects.toThrow();

    expect(fn).not.toHaveBeenCalled();
    expect(end, 'lock client was not closed after connect() failed').toHaveBeenCalled();
  });
});
