import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { Client } from 'pg';
import { envValue } from './helpers/dotenv';
import { isThrowawayDbName, skipOrFailInCi } from './helpers/live-db-role';
import { enqueueJob } from '@/lib/jobs/enqueue';

/**
 * NG-457 B1 (live): the Admin Console "queue the K2 import" button must not stay stuck once a
 * queued K2 job failed for good. The handler enqueues with `replaceFailed: true`, so:
 *  - a failed-for-good row under `k2-monthly-cordis:manual` is replaced by a new one (added: true);
 *  - a queued row is left alone and the press adds nothing (added: false, same row id).
 * The unit test in admin-cordis-queue-k2.test.ts only checks the option is passed; this proves the
 * database effect of `replaceFailed` on the real queue table.
 *
 * Writes only on a throwaway database (`isThrowawayDbName`), and deletes only its own unlocked rows
 * under this key. It reads and edits the queue table over a plain pg connection: graphile-worker's
 * makeWorkerUtils is reserved for the guarded suite (live-suite-shared-db-guard.test.ts, NG-292).
 * Skips locally without a DB, fails in CI.
 */

const SUITE = 'admin-cordis-k2-replace-failed.live';
const DB_URL = envValue('DATABASE_URL');
const JOB = 'k2-monthly-cordis' as const;
const KEY = `${JOB}:manual`;
const MONTH = '2026-12';

let client: Client | undefined;
let ready = false;

async function rowsFor(): Promise<{ id: string; attempts: number; max_attempts: number; locked: boolean }[]> {
  return (
    await client!.query<{ id: string; attempts: number; max_attempts: number; locked: boolean }>(
      `select id::text as id, attempts, max_attempts, locked_at is not null as locked
         from graphile_worker._private_jobs where key = $1 order by id`,
      [KEY]
    )
  ).rows;
}

beforeAll(async () => {
  if (!DB_URL) {
    skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
    return;
  }
  const name = decodeURIComponent(new URL(DB_URL).pathname.slice(1));
  if (!isThrowawayDbName(name)) {
    throw new Error(
      `${SUITE}: refusing to write on database "${name}": not a test or isolated-gate database ` +
        '(the shared dev database is "fabrika"). Point DATABASE_URL at `fabrika_test_ng<number>`.'
    );
  }
  try {
    client = new Client({ connectionString: DB_URL });
    await client.connect();
    ready = true;
  } catch (e) {
    skipOrFailInCi(SUITE, `database unavailable: ${e instanceof Error ? e.message : String(e)}`);
  }
});

afterAll(async () => {
  await client?.end();
});

beforeEach(async () => {
  if (!ready) return;
  // The schema is created by the first enqueueJob (its own connection); before that there is nothing to clear.
  const exists = (await client!.query<{ r: string | null }>(`select to_regclass('graphile_worker._private_jobs')::text as r`)).rows[0]?.r;
  if (!exists) return;
  // Only this suite's key, and never a locked (running) row.
  await client!.query('delete from graphile_worker._private_jobs where key = $1 and locked_at is null', [KEY]);
});

describe('handleQueueK2Import queue step (NG-457 B1)', () => {
  test('a K2 job that failed for good is replaced: the press queues a new one (added: true)', async () => {
    if (!ready) return;
    const first = await enqueueJob(JOB, { month: MONTH }, { connectionString: DB_URL });
    expect(first.added).toBe(true);
    // Simulate "every attempt used": the worker gave up and the row stays unlocked.
    await client!.query('update graphile_worker._private_jobs set attempts = max_attempts where key = $1', [KEY]);

    const second = await enqueueJob(JOB, { month: MONTH }, { connectionString: DB_URL, replaceFailed: true });

    expect(second.added).toBe(true);
    const rows = await rowsFor();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attempts: 0, locked: false });
    expect(rows[0]!.id).not.toBe(String(first.job.id));
  });

  test('a K2 job still queued is not replaced: the press adds nothing (added: false, same row)', async () => {
    if (!ready) return;
    const first = await enqueueJob(JOB, { month: MONTH }, { connectionString: DB_URL });
    expect(first.added).toBe(true);

    const second = await enqueueJob(JOB, { month: MONTH }, { connectionString: DB_URL, replaceFailed: true });

    expect(second.added).toBe(false);
    const rows = await rowsFor();
    expect(rows.map((r) => r.id)).toEqual([String(first.job.id)]);
  });
});
