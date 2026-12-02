// NG-394 — the watchdog behind tests/helpers/ddl-restore-guard.ts. Not a test; run by that helper only.
//
// Started detached (own session, own process group) with an IPC channel to the test process. It
// connects first and says `ready`; the test commits its DDL mutation only after that. Then:
//   - `disarm` from the test (the test restored the object itself): exit without touching the DB;
//   - the IPC channel closes without a `disarm` (the test process died: SIGKILL, OOM, a closed pane,
//     a killed process group): run the restore steps, then exit.
// Inputs come from the environment, not argv, so the database URL does not show in `ps`.
//
// NG-399 (K3-1..K3-3):
//   K3-1  the steps run one statement per query (each commits and releases its locks on its own).
//   K3-2  the restore cannot wait forever: `lock_timeout` bounds every lock wait (advisory locks
//         included), and a backstop timer ends the process if anything else hangs.
//   K3-3  stdio is ignored, so a failed restore (or a failed connect) appends one line to
//         <os.tmpdir()>/ddl-restore-guard-<pid>.log. The file stays: it is the only trace.
import { appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

const url = process.env.DDL_RESTORE_GUARD_URL;
const steps = JSON.parse(process.env.DDL_RESTORE_GUARD_STEPS ?? '[]');
const lockKeys = JSON.parse(process.env.DDL_RESTORE_GUARD_LOCKS ?? '[]');
const LOCK_TIMEOUT = process.env.DDL_RESTORE_GUARD_LOCK_TIMEOUT || '120s';
const DEADLINE_MS = Number(process.env.DDL_RESTORE_GUARD_DEADLINE_MS || 150_000);
const LOG_FILE = join(tmpdir(), `ddl-restore-guard-${process.pid}.log`);

if (!url || steps.length === 0 || typeof process.send !== 'function') process.exit(2);

// The step the restore was on when it failed ('' = none yet): a lock wait has `pg_advisory_lock` here.
let current = '';
const oneLine = (s) => String(s).replace(/\s+/g, ' ').slice(0, 160);

/**
 * One line per failure: time, pid, stage, reason, the restore steps, and the step it was on. The steps
 * are always in the line, so a reader can match the line to its fixture even when it failed on a lock
 * before reaching any step. Never throws.
 */
function logFailure(stage, err) {
  const reason = err instanceof Error ? err.message : String(err);
  const line = `${new Date().toISOString()} pid=${process.pid} ${stage}: ${oneLine(reason)} [steps: ${oneLine(steps.join('; '))}] [at: ${current ? oneLine(current) : '-'}]`;
  try {
    // NG-399 K3-b: the line names DDL text and error messages, so the file is owner-only (0600).
    // `mode` applies when the file is created; an existing file keeps its mode.
    appendFileSync(LOG_FILE, `${line}\n`, { mode: 0o600 });
  } catch {
    // Nothing else to do: the process is exiting with a non-zero code either way.
  }
}

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
let disarmed = false;

// Backstop for a hang that lock_timeout does not cover (a connection that never answers). unref: the
// timer does not keep an idle process alive; a pending query does, and then it fires.
const deadline = setTimeout(() => {
  logFailure('deadline', new Error(`restore did not finish within ${DEADLINE_MS} ms`));
  process.exit(12);
}, DEADLINE_MS);
deadline.unref();

async function restore() {
  if (disarmed) return;
  try {
    current = `SET lock_timeout = '${LOCK_TIMEOUT}'`;
    await client.query(current);
    // The dead test's advisory locks went with its connections; take them again so the restore does
    // not run under a file that holds them (the same locks the test held around its mutation).
    current = 'pg_advisory_lock';
    // NG-399 K3-a: `current` names the lock being waited on, so a deadline line says which one.
    for (const key of lockKeys) {
      current = `pg_advisory_lock ${key}`;
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
    }
    current = 'pg_advisory_lock';
    for (const step of steps) {
      current = step;
      await client.query(step);
    }
    current = '';
  } finally {
    await client.end().catch(() => {});
  }
}

try {
  await client.connect();
} catch (err) {
  logFailure('connect', err);
  process.exit(3);
}
client.on('error', (err) => {
  logFailure('connection', err);
  process.exit(4);
});

process.on('message', (msg) => {
  if (msg === 'disarm') {
    disarmed = true;
    void client.end().finally(() => process.exit(0));
  }
});
process.on('disconnect', () => {
  void restore().then(
    () => process.exit(disarmed ? 0 : 10),
    (err) => {
      logFailure('restore', err);
      process.exit(11);
    }
  );
});
process.send('ready');
