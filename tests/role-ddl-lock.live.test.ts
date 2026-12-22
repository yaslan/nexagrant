import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { ROLE_DDL_LOCK, withRoleDdlLock } from '../scripts/role-ddl-lock';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-604 — the cluster-wide role-DDL lock (scripts/role-ddl-lock.ts, NG-574/NG-575) must actually be
 * taken around the function it wraps.
 *
 * Regression this catches: `withRoleDdlLock` made a no-op (`return fn()`). The concurrent `db:rls-role`
 * runs in tests/setup-rls-role-owner.live.test.ts then stayed green, because the race needs two
 * sessions at once and a solo run never hits it. These tests observe the lock from a second session
 * instead of relying on a race:
 *   - while another session holds the lock, `fn` must not start;
 *   - while `fn` runs, a second session must not be able to take the lock;
 *   - the lock is released when `fn` returns and when `fn` throws.
 *
 * Only `pg_advisory_lock` on the `postgres` database is used; no table, no role and no database is
 * created or dropped, so this is safe on the shared database.
 */

const SUITE = 'withRoleDdlLock live test';
const ADMIN_URL = envValue('DATABASE_URL');
/** How long `fn` is given to start while the lock is held elsewhere. A correct lock never starts it, so the window only has to be long enough for a broken lock to start it. */
const HOLD_MS = 500;

function postgresUrl(source: string): string {
  const url = new URL(source);
  url.pathname = '/postgres';
  return url.toString();
}

let reachable = false;
if (ADMIN_URL) {
  const probe = new pg.Client({ connectionString: postgresUrl(ADMIN_URL) });
  await probe.connect().then(
    () => (reachable = true),
    () => undefined
  );
  await probe.end().catch(() => undefined);
}
const missing = !ADMIN_URL ? 'DATABASE_URL is not set' : !reachable ? 'database unavailable' : undefined;
if (missing) {
  skipOrFailInCi(SUITE, missing);
}
const ready = reachable;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function connect(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

/** True when a session other than the caller's can take the role-DDL lock right now. Takes and releases it when it can. */
async function anotherSessionCanTakeLock(url: string): Promise<boolean> {
  const probe = await connect(url);
  try {
    const { rows } = await probe.query<{ got: boolean }>(
      'SELECT pg_try_advisory_lock(hashtext($1)) AS got',
      [ROLE_DDL_LOCK]
    );
    const got = rows[0]?.got === true;
    if (got) {
      await probe.query('SELECT pg_advisory_unlock(hashtext($1))', [ROLE_DDL_LOCK]);
    }
    return got;
  } finally {
    await probe.end().catch(() => undefined);
  }
}

/**
 * How long the release check waits for a holder that is still in its critical section. A concurrent
 * setup run (setup-rls-role-owner, check-rls-live) holds the lock for a few seconds at most. This is a
 * single bounded wait, not a retry: a lock this process really failed to release never frees, so the
 * wait ends and the check returns false.
 */
const RELEASE_WAIT_MS = 20_000;

/**
 * True when a session other than the caller's can take the role-DDL lock within RELEASE_WAIT_MS.
 * NG-606: a one-shot try (`anotherSessionCanTakeLock`) right after fn returns reads a concurrent
 * worker's acquisition as "not released" and fails the test although the lock was released. Waiting
 * on the lock with a lock_timeout asks the question the test means: is it free, or taken by something
 * that never lets go?
 */
async function lockBecomesFree(url: string): Promise<boolean> {
  const probe = await connect(url);
  try {
    await probe.query(`SET lock_timeout = '${RELEASE_WAIT_MS}ms'`);
    await probe.query('SELECT pg_advisory_lock(hashtext($1))', [ROLE_DDL_LOCK]);
    await probe.query('SELECT pg_advisory_unlock(hashtext($1))', [ROLE_DDL_LOCK]);
    return true;
  } catch (error) {
    if ((error as { code?: string } | null)?.code === '55P03') return false;
    throw error;
  } finally {
    await probe.end().catch(() => undefined);
  }
}

describe.skipIf(!ready)(SUITE, () => {
  const url = ready ? postgresUrl(ADMIN_URL as string) : '';
  let holder: pg.Client | undefined;

  // A failing assertion must not leave the lock held for the next test.
  afterEach(async () => {
    if (holder) {
      await holder.query('SELECT pg_advisory_unlock(hashtext($1))', [ROLE_DDL_LOCK]).catch(() => undefined);
      await holder.end().catch(() => undefined);
      holder = undefined;
    }
  });

  it('does not start fn while another session holds the role-DDL lock', async () => {
    holder = await connect(url);
    await holder.query('SELECT pg_advisory_lock(hashtext($1))', [ROLE_DDL_LOCK]);

    let entered = false;
    const run = withRoleDdlLock(ADMIN_URL as string, async () => {
      entered = true;
      return 'ran';
    });

    await sleep(HOLD_MS);
    const enteredWhileHeld = entered;

    await holder.query('SELECT pg_advisory_unlock(hashtext($1))', [ROLE_DDL_LOCK]);
    expect(enteredWhileHeld, 'fn started while another session held the role-DDL lock').toBe(false);

    await expect(run).resolves.toBe('ran');
    expect(entered).toBe(true);
  }, 30_000);

  it('keeps another session from taking the role-DDL lock while fn runs', async () => {
    let takeable: boolean | undefined;
    await withRoleDdlLock(ADMIN_URL as string, async () => {
      takeable = await anotherSessionCanTakeLock(url);
    });
    expect(takeable, 'a second session took the role-DDL lock while fn was running').toBe(false);
  }, 30_000);

  it('releases the role-DDL lock once fn has returned', async () => {
    await withRoleDdlLock(ADMIN_URL as string, async () => undefined);
    expect(await lockBecomesFree(url), 'the role-DDL lock was still held after fn returned').toBe(true);
  }, 60_000);

  it('releases the role-DDL lock when fn throws', async () => {
    await expect(
      withRoleDdlLock(ADMIN_URL as string, async () => {
        throw new Error('NG-604 probe failure');
      })
    ).rejects.toThrow('NG-604 probe failure');
    expect(await lockBecomesFree(url), 'the role-DDL lock was still held after fn threw').toBe(true);
  }, 60_000);
});
