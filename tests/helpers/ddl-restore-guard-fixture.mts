/**
 * NG-394 — a stand-in for a mutation test, run as its own process by tests/ddl-restore-guard.live.test.ts
 * so that test can kill -9 it mid-mutation. Not a test file.
 *
 * Commits `create schema <FIXTURE_SCHEMA>` (the mutation; restore = drop it). A schema of its own, not a
 * table in public: rls:verify flags any public table without RLS, and other files run it in parallel, prints MUTATED, then:
 *   FIXTURE_MODE=guard-hang   under withDdlRestoreGuard, waits to be killed;
 *   FIXTURE_MODE=bare-hang    without the guard (the pre-NG-394 shape), waits to be killed;
 *   FIXTURE_MODE=guard-return under the guard, returns without restoring (the guard must not restore
 *                             after a disarm), prints DONE and exits.
 * NG-399: FIXTURE_LOCKS (JSON array of lock names) are passed to the guard as the locks the restore
 * takes; FIXTURE_RESTORE (optional) replaces the restore SQL, to make the restore fail on purpose.
 */
import pg from 'pg';
import { withDdlRestoreGuard } from './ddl-restore-guard';

const url = process.env.FIXTURE_URL;
const table = process.env.FIXTURE_SCHEMA;
const mode = process.env.FIXTURE_MODE;
if (!url || !table || !/^ng394_guard_[0-9a-f]+$/.test(table)) throw new Error('fixture: FIXTURE_URL / FIXTURE_SCHEMA missing or unexpected');

const client = new pg.Client({ connectionString: url });
await client.connect();
const mutate = async (): Promise<void> => {
  await client.query(`create schema ${table}`);
  console.log('MUTATED');
};
const hang = (): Promise<never> => new Promise(() => {});
const restore = process.env.FIXTURE_RESTORE ?? `drop schema if exists ${table} cascade`;
const locks: string[] = JSON.parse(process.env.FIXTURE_LOCKS ?? '[]');

if (mode === 'guard-hang') {
  await withDdlRestoreGuard(url, restore, async () => {
    await mutate();
    return hang();
  }, locks);
} else if (mode === 'bare-hang') {
  await mutate();
  await hang();
} else if (mode === 'guard-return') {
  await withDdlRestoreGuard(url, restore, mutate, locks);
  await client.end();
  console.log('DONE');
} else throw new Error(`fixture: unknown FIXTURE_MODE ${String(mode)}`);
