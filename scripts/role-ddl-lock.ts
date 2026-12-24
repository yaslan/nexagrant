import pg from 'pg';

/**
 * NG-574 / NG-575: the one lock every cluster-role DDL run takes. Roles are cluster-wide: ALTER ROLE,
 * CREATE ROLE and GRANT ... TO write pg_authid / pg_auth_members / pg_database rows every database
 * shares, and two of them at once fail with "tuple concurrently updated". Two scripts take this lock:
 * setup-rls-role.ts (provisioning the app and system roles) and check-rls-live.ts (its throwaway probe
 * role, NG-547). Nothing else writes these rows.
 *
 * An advisory lock is scoped to the database it is taken in, so every run takes it on the same
 * database, `postgres` (present on every cluster and never dropped by a test), whatever database
 * its own URL names. Released when the connection closes, so a crashed run cannot leave it held.
 *
 * Deadlock invariant (the one that matters; this lock is NOT always the outermost one: test files
 * hold test-db locks (test-db-lock.ts) and a child check-rls-live takes this lock inside them):
 *   - the holder of the role-DDL lock never waits for another lock;
 *   - GRANT and DROP OWNED are the only statements here that touch tables, and they do not wait for
 *     a table lock (measured on PG16, NG-575: both returned under lock_timeout while another session
 *     held ACCESS EXCLUSIVE on the table).
 * Under that invariant no wait cycle can close through this lock. If table DDL that waits is ever
 * added inside this lock, a cycle with the test-db locks becomes possible: revisit the lock order in
 * test-db-lock.ts before doing that.
 */
export const ROLE_DDL_LOCK = 'cluster:rls-role-ddl';

export async function withRoleDdlLock<T>(adminUrl: string, fn: () => Promise<T>): Promise<T> {
  const lockUrl = new URL(adminUrl);
  lockUrl.pathname = '/postgres';
  const lock = new pg.Client({ connectionString: lockUrl.toString() });
  // NG-611 (N-1): the lock session sits idle while fn works on its own connection. If it drops meanwhile
  // (network, server restart, pg_terminate_backend), pg emits 'error' on it. Without a listener that event
  // is thrown as unhandled and kills the process. The error is kept instead, and the call rejects with it
  // after fn returns: fn's work ran without the lock, so the caller must see a failure, not a silent success.
  let lockFailed = false;
  let lockError: unknown;
  lock.on('error', (error) => {
    if (!lockFailed) lockError = error;
    lockFailed = true;
  });
  try {
    // NG-606: connect inside the try, so a failed connect still reaches the finally and closes the client.
    await lock.connect();
    await lock.query('SELECT pg_advisory_lock(hashtext($1))', [ROLE_DDL_LOCK]);
    const result = await fn();
    if (lockFailed) throw lockError;
    return result;
  } finally {
    await lock.end().catch(() => {});
  }
}
