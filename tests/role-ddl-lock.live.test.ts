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
 * How long the release check waits for a holder that is still in its critical section. NG-611 (item 4):
 * measured, not assumed. The role-DDL lock hold (acquire to fn return) was traced over the full `pnpm test`:
 * at most 138 ms; under heavy load (a sweep plus two concurrent rls:verify loops) at most 303 ms. 5 s is
 * 16 to 36 times that. A single bounded wait, not a retry: a lock this process really failed to release never
 * frees, so the wait ends and the check reports it.
 */
const RELEASE_WAIT_MS = 5_000;

type ReleaseVerdict = { free: true } | { free: false; message: string };

/** Sessions that hold the role-DDL lock right now: pid and state. A bigint key splits into classid (high 32 bits) and objid (low 32 bits). */
const HOLDERS_SQL = `SELECT a.pid, a.state FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
  WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
    AND l.classid::bigint = ((hashtext($1)::bigint >> 32) & 4294967295)
    AND l.objid::bigint = (hashtext($1)::bigint & 4294967295)`;

/** pid and state of every session holding the role-DDL lock, read from a separate connection. */
async function holdersNow(url: string): Promise<{ pid: number; state: string | null }[]> {
  const probe = await connect(url);
  try {
    const { rows } = await probe.query<{ pid: number; state: string | null }>(HOLDERS_SQL, [ROLE_DDL_LOCK]);
    return rows;
  } finally {
    await probe.end().catch(() => undefined);
  }
}

/**
 * NG-611 (B-1, R2): after the wait runs out, the lock is held by some session. `takerPid` is the session
 * that took it in the run under test (read from inside fn, while it held the lock). Its pid tells the two
 * cases apart:
 *   - the same pid still holds it: the code that took it never released it. "kilit hiç bırakılmadı".
 *   - another pid holds it: that session is a different run, and the wait ran out on it. "bekleme doldu".
 * The holder's state is not used: a lock session sits idle for the whole critical section, because fn
 * does its work on its own connection (setup-rls-role, check-rls-live, the sweep).
 */
async function releaseVerdict(url: string, takerPid: number, waitMs = RELEASE_WAIT_MS): Promise<ReleaseVerdict> {
  const probe = await connect(url);
  try {
    await probe.query(`SET lock_timeout = '${waitMs}ms'`);
    await probe.query('SELECT pg_advisory_lock(hashtext($1))', [ROLE_DDL_LOCK]);
    await probe.query('SELECT pg_advisory_unlock(hashtext($1))', [ROLE_DDL_LOCK]);
    return { free: true };
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== '55P03') throw error;
  } finally {
    await probe.end().catch(() => undefined);
  }
  const holders = await holdersNow(url);
  const holder = holders[0];
  if (holder && holder.pid === takerPid) {
    return {
      free: false,
      message: `kilit hiç bırakılmadı: pid ${takerPid} oturumu (durum ${holder.state ?? 'bilinmiyor'}) kilidi hâlâ tutuyor`,
    };
  }
  const who = holder
    ? `tutan başka oturum pid ${holder.pid} (durum ${holder.state ?? 'bilinmiyor'})`
    : 'tutan oturum görünmüyor';
  return { free: false, message: `bekleme doldu: kilit ${waitMs} ms içinde boşalmadı (SQLSTATE 55P03); ${who}` };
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
    let taker = 0;
    await withRoleDdlLock(ADMIN_URL as string, async () => {
      taker = (await holdersNow(url))[0]?.pid ?? 0;
    });
    expect(taker, 'fn could not see the lock session holding the role-DDL lock').toBeGreaterThan(0);
    const verdict = await releaseVerdict(url, taker);
    expect(verdict.free, verdict.free ? '' : verdict.message).toBe(true);
  }, 60_000);

  it('says "kilit hiç bırakılmadı" when the session that took the lock still holds it', async () => {
    holder = await connect(url);
    await holder.query('SELECT pg_advisory_lock(hashtext($1))', [ROLE_DDL_LOCK]);
    const { rows } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const verdict = await releaseVerdict(url, rows[0]!.pid, 500);
    expect(verdict.free).toBe(false);
    expect(verdict.free ? '' : verdict.message).toMatch(/kilit hiç bırakılmadı/);
    expect(verdict.free ? '' : verdict.message).not.toMatch(/bekleme doldu/);
  }, 30_000);

  it('says "bekleme doldu" when another session holds the lock while its work runs on a separate connection', async () => {
    // Run A takes and releases the lock; its pid is what the release check is about.
    let takerPid = 0;
    await withRoleDdlLock(ADMIN_URL as string, async () => {
      takerPid = (await holdersNow(url))[0]?.pid ?? 0;
    });
    // Run B, as in production: its lock session stays idle, and the work runs on another connection.
    holder = await connect(url);
    await holder.query('SELECT pg_advisory_lock(hashtext($1))', [ROLE_DDL_LOCK]);
    const worker = await connect(url);
    const busy = worker.query('SELECT pg_sleep(3)').finally(() => worker.end().catch(() => undefined));
    const verdict = await releaseVerdict(url, takerPid, 500);
    await busy;
    expect(verdict.free).toBe(false);
    expect(verdict.free ? '' : verdict.message).toMatch(/bekleme doldu/);
    expect(verdict.free ? '' : verdict.message).not.toMatch(/hiç bırakılmadı/);
  }, 30_000);

  it('a lock session that drops while fn runs makes the call fail, and does not crash the process', async () => {
    // NG-611 (N-1): the lock session is terminated from another connection while fn holds the lock.
    let finished = false;
    const run = withRoleDdlLock(ADMIN_URL as string, async () => {
      const [lockSession] = await holdersNow(url);
      const killer = await connect(url);
      try {
        await killer.query('SELECT pg_terminate_backend($1)', [lockSession?.pid ?? 0]);
      } finally {
        await killer.end().catch(() => undefined);
      }
      await sleep(300);
      finished = true;
      return 'ran';
    });
    await expect(run).rejects.toThrow();
    expect(finished, 'fn did not run to its end after the lock session dropped').toBe(true);
  }, 30_000);

  it('releases the role-DDL lock when fn throws', async () => {
    let taker = 0;
    await expect(
      withRoleDdlLock(ADMIN_URL as string, async () => {
        taker = (await holdersNow(url))[0]?.pid ?? 0;
        throw new Error('NG-604 probe failure');
      })
    ).rejects.toThrow('NG-604 probe failure');
    expect(taker, 'fn could not see the lock session holding the role-DDL lock').toBeGreaterThan(0);
    const verdict = await releaseVerdict(url, taker);
    expect(verdict.free, verdict.free ? '' : verdict.message).toBe(true);
  }, 60_000);
});
