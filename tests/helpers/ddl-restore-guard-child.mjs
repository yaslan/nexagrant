// NG-394 — the watchdog behind tests/helpers/ddl-restore-guard.ts. Not a test; run by that helper only.
//
// Started detached (own session, own process group) with an IPC channel to the test process. It
// connects first and says `ready`; the test commits its DDL mutation only after that. Then:
//   - `disarm` from the test (the test restored the object itself): exit without touching the DB;
//   - the IPC channel closes without a `disarm` (the test process died: SIGKILL, OOM, a closed pane,
//     a killed process group): run the restore SQL, then exit.
// Inputs come from the environment, not argv, so the database URL does not show in `ps`.
import pg from 'pg';

const url = process.env.DDL_RESTORE_GUARD_URL;
const restoreSql = process.env.DDL_RESTORE_GUARD_SQL;
const lockKeys = JSON.parse(process.env.DDL_RESTORE_GUARD_LOCKS ?? '[]');

if (!url || !restoreSql || typeof process.send !== 'function') process.exit(2);

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
let disarmed = false;

async function restore() {
  if (disarmed) return;
  try {
    // The dead test's advisory locks went with its connections; take them again so the restore does
    // not run under a file that holds them (the same locks the test held around its mutation).
    for (const key of lockKeys) await client.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
    await client.query(restoreSql);
  } finally {
    await client.end().catch(() => {});
  }
}

try {
  await client.connect();
} catch {
  process.exit(3);
}
client.on('error', () => process.exit(4));

process.on('message', (msg) => {
  if (msg === 'disarm') {
    disarmed = true;
    void client.end().finally(() => process.exit(0));
  }
});
process.on('disconnect', () => {
  void restore().then(
    () => process.exit(disarmed ? 0 : 10),
    () => process.exit(11)
  );
});
process.send('ready');
