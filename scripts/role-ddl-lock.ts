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
 * its own URL names. It is the outermost lock a run holds and it never waits for another lock while
 * holding it, so no wait cycle can form with the test-db locks (test-db-lock.ts). Released when the
 * connection closes, so a crashed run cannot leave it held.
 */
export const ROLE_DDL_LOCK = 'cluster:rls-role-ddl';

export async function withRoleDdlLock<T>(adminUrl: string, fn: () => Promise<T>): Promise<T> {
  const lockUrl = new URL(adminUrl);
  lockUrl.pathname = '/postgres';
  const lock = new pg.Client({ connectionString: lockUrl.toString() });
  await lock.connect();
  try {
    await lock.query('SELECT pg_advisory_lock(hashtext($1))', [ROLE_DDL_LOCK]);
    return await fn();
  } finally {
    await lock.end().catch(() => {});
  }
}
