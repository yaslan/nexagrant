import type { PrismaClient } from '@prisma/client';

/**
 * NG-553: lock-ordering tests without a fixed sleep. A test starts a transaction, reads its backend
 * pid with `backendPid`, and lets the next step run only once that backend is seen waiting on a row
 * lock in pg_stat_activity (`wait_event_type = 'Lock'`), or once its work has already finished
 * (a code path that takes no lock never waits, and the test reads what it wrote).
 */

type RawQuery = Pick<PrismaClient, '$queryRaw'>;

export async function backendPid(q: RawQuery): Promise<number> {
  const rows = await q.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
  const pid = rows[0]?.pid;
  if (typeof pid !== 'number') throw new Error('backendPid: pg_backend_pid() returned no row');
  return pid;
}

/**
 * Polls (25 ms) until the backend named by `pid()` waits on a lock, or `work` settles.
 * Throws after `timeoutMs`: a test that reaches neither state is broken, not slow.
 */
export async function waitForLockWaitOrSettle(
  observer: RawQuery,
  pid: () => number | undefined,
  work: Promise<unknown>,
  timeoutMs = 10_000,
): Promise<'lock_wait' | 'settled'> {
  let settled = false;
  work.then(
    () => (settled = true),
    () => (settled = true),
  );
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (settled) return 'settled';
    const p = pid();
    if (p !== undefined) {
      const rows = await observer.$queryRaw<Array<{ waiting: boolean }>>`
        SELECT ("wait_event_type" = 'Lock') AS waiting FROM pg_stat_activity WHERE "pid" = ${p}`;
      if (rows[0]?.waiting === true) return 'lock_wait';
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitForLockWaitOrSettle: backend neither waited on a lock nor finished within ${timeoutMs} ms`);
}
