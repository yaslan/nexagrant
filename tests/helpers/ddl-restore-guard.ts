import { fork } from 'node:child_process';
import { join } from 'node:path';
import { testDbLockKey } from './test-db-lock';

/**
 * NG-394 (NG-243 review Ö-1) — a committed DDL mutation that comes back even when the test dies.
 *
 * The rls:verify mutation tests commit a mutated policy or view, run `scripts/check-rls-live.ts` as a
 * child process, and restore in `finally`. They cannot use BEGIN … ROLLBACK: the measurement runs in
 * other processes on other connections, which never see uncommitted DDL, so the mutant would go
 * unnoticed (measured, NG-394 report: rls:verify exits 0 while the mutation sits in an open
 * transaction). A `finally` does not run on SIGKILL, an OOM kill or a closed pane, and the mutation
 * stayed on the database until the next `pnpm db:rls`.
 *
 * This starts a watchdog (ddl-restore-guard-child.mjs) before the mutation: detached, in its own
 * session, so a kill of the test's process group does not reach it, with an IPC channel to this
 * process and its own database connection. If this process dies the channel closes and the watchdog
 * runs `restoreSql` (under `locks`, the advisory locks the test held). If `fn` returns or throws, the
 * test's own `finally` has restored and the watchdog is disarmed. `restoreSql` must be idempotent: a
 * kill between the test's restore and the disarm runs it twice.
 *
 * The guard is up (connected) before `fn` runs; if it cannot start, `fn` does not run.
 */
const CHILD = join(import.meta.dirname, 'ddl-restore-guard-child.mjs');
const READY_TIMEOUT_MS = 15_000;

/**
 * NG-399 (K3-1): `restore` is one statement or a list. A list is sent one statement per query, so each
 * DROP/CREATE POLICY commits (and releases its ACCESS EXCLUSIVE lock) on its own. A multi-statement
 * simple query runs as ONE transaction, and every ACCESS EXCLUSIVE lock it takes is held until that
 * transaction ends: with several tables in one list, the restore then held all of them at once.
 *
 * A list is NOT atomic: it is committed step by step, so a failure part-way leaves the earlier steps
 * applied. Every step therefore has to be idempotent (re-running the whole list must be harmless).
 */
export async function withDdlRestoreGuard<T>(
  url: string,
  restore: string | readonly string[],
  fn: () => Promise<T>,
  locks: readonly string[] = []
): Promise<T> {
  const steps = typeof restore === 'string' ? [restore] : [...restore];
  const child = fork(CHILD, [], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: {
      ...process.env,
      DDL_RESTORE_GUARD_URL: url,
      DDL_RESTORE_GUARD_STEPS: JSON.stringify(steps),
      DDL_RESTORE_GUARD_LOCKS: JSON.stringify(locks.map(testDbLockKey)),
    },
  });
  const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
  await new Promise<void>((ready, fail) => {
    const timer = setTimeout(() => fail(new Error('ddl-restore-guard: watchdog did not report ready')), READY_TIMEOUT_MS);
    child.once('message', (msg) => {
      clearTimeout(timer);
      if (msg === 'ready') ready();
      else fail(new Error(`ddl-restore-guard: unexpected message ${String(msg)}`));
    });
    void exited.then((code) => {
      clearTimeout(timer);
      fail(new Error(`ddl-restore-guard: watchdog exited with ${String(code)} before it was ready`));
    });
  }).catch((err: unknown) => {
    child.kill('SIGKILL');
    throw err;
  });
  let ok = false;
  try {
    const result = await fn();
    ok = true;
    return result;
  } finally {
    if (child.connected) child.send('disarm');
    const code = await exited;
    // Not over an error from fn: the test's own failure is the one to show.
    if (ok && code !== 0) throw new Error(`ddl-restore-guard: watchdog exited with ${String(code)} on disarm`);
  }
}
