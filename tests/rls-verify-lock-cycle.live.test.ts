import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';
import { holdTestDbLocks, INTAKE_DDL_LOCKS } from './helpers/test-db-lock';

/**
 * NG-617: rls:verify holds an exported snapshot open on the owner connection. Every table that
 * snapshot has read keeps its ACCESS SHARE lock until the transaction ends. A DDL (here an
 * ACCESS EXCLUSIVE lock, as DROP TRIGGER takes) queued behind that lock then also blocks the
 * reader, which waits for the DDL. The owner waits for the reader's answer in Node, so nothing
 * ends the transaction: no Postgres deadlock is detected and rls:verify hangs for good (dev, 1 run
 * in 3 timed out at 300 s; NG-611 evidence).
 *
 * This test makes the collision deterministic. rls:verify pauses at the `pick` stage, after the
 * owner has read the sampled table inside the snapshot and before the reader reads it. While it is
 * paused the test queues an ACCESS EXCLUSIVE lock on exactly that table. Then the probe continues.
 *
 * Expected after the fix: the probe ends in bounded time. A lock timeout on the reader is retried
 * with a fresh snapshot once the DDL has been granted and released; the probe ends green.
 * Before the fix the probe never returns: the test detects the hang, prints pg_blocking_pids, kills
 * the whole probe process group (no orphan survives) and fails.
 */
const SUITE = 'rls:verify lock cycle: a DDL queued behind the open snapshot';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const OWNER_URL = envValue('DATABASE_URL');
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const PAUSE_WAIT_MS = 120_000;
/** A probe still running after this long is the hang. A bounded fixed probe finishes well before it. */
const HANG_AFTER_MS = 120_000;
const QUEUE_WAIT_MS = 30_000;

const owner = new pg.Client({ connectionString: OWNER_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const HAS_DB = Boolean(OWNER_URL && RLS_URL) && (await owner.connect().then(() => true).catch(() => false));
if (!HAS_DB) skipOrFailInCi(SUITE, 'DATABASE_URL / DATABASE_URL_RLS_TEST is not set, or Postgres is unreachable');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quoteIdent = (id: string): string => `"${id.replace(/"/g, '""')}"`;

type ProbeRun = { status: number | null; out: string };

/**
 * Starts rls:verify in its own process group, so that killing the group also ends the tsx child
 * and the node process it starts. Killing only the direct child is what left a probe running for
 * 16 minutes with its lock held (NG-617 evidence).
 */
function startProbe(pauseFile: string): { done: Promise<ProbeRun>; killGroup: () => void } {
  let child: ChildProcess | undefined;
  const done = new Promise<ProbeRun>((resolveRun, reject) => {
    child = spawn(TSX, ['scripts/check-rls-live.ts', '--require-db'], {
      cwd: REPO,
      detached: true,
      env: {
        ...process.env,
        DATABASE_URL: RLS_URL,
        DATABASE_URL_RLS_TEST: RLS_URL,
        OWNER_DATABASE_URL: OWNER_URL,
        RLS_VERIFY_TEST_PAUSE_FILE: pauseFile,
        RLS_VERIFY_TEST_MODE: 'ng584-pause',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', reject);
    child.on('close', (status) => resolveRun({ status, out }));
  });
  return {
    done,
    killGroup: () => {
      if (child?.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // The group is already gone.
        }
      }
    },
  };
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await sleep(50);
  }
}

describe.skipIf(!HAS_DB)('NG-617: ' + SUITE, () => {
  let releaseLocks: (() => Promise<void>) | undefined;
  let workDir = '';

  beforeAll(async () => {
    releaseLocks = await holdTestDbLocks(OWNER_URL!, INTAKE_DDL_LOCKS);
    workDir = mkdtempSync(join(tmpdir(), 'ng617-lock-cycle-'));
  }, 300_000);

  afterAll(async () => {
    await owner.end().catch(() => {});
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    await releaseLocks?.();
  });

  it('returns in bounded time when a DDL is queued behind the snapshot on the sampled table', async () => {
    const pauseFile = join(workDir, 'pause');
    // The snapshot stage is not part of this collision: release it up front.
    writeFileSync(`${pauseFile}.snapshot.go`, '');
    const probe = startProbe(pauseFile);

    await waitForFile(`${pauseFile}.pick.ready`, PAUSE_WAIT_MS);
    const { table } = JSON.parse(readFileSync(`${pauseFile}.pick.ready`, 'utf8')) as { table: string };

    // The DDL: ACCESS EXCLUSIVE on the sampled table, the lock class DROP TRIGGER takes. It queues
    // behind the owner's ACCESS SHARE. Released (rolled back) the moment it is granted, so a retry
    // of the probe can run.
    const ddl = new pg.Client({ connectionString: OWNER_URL });
    await ddl.connect();
    await ddl.query('begin');
    const ddlState = ddl
      .query(`lock table ${quoteIdent(table)} in access exclusive mode`)
      .then(async () => {
        await ddl.query('rollback');
        return 'granted';
      })
      .catch(async (e: Error) => {
        await ddl.query('rollback').catch(() => {});
        return `error: ${e.message}`;
      });

    const queueDeadline = Date.now() + QUEUE_WAIT_MS;
    let queued = 0;
    while (queued === 0 && Date.now() < queueDeadline) {
      queued = (
        await owner.query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like 'lock table%'`
        )
      ).rows[0]?.n ?? 0;
      if (queued === 0) await sleep(50);
    }
    expect(queued, 'the DDL really queued behind the snapshot').toBe(1);

    writeFileSync(`${pauseFile}.pick.go`, '');

    const finished = await Promise.race([
      probe.done.then((r) => ({ done: true as const, r })),
      sleep(HANG_AFTER_MS).then(() => ({ done: false as const })),
    ]);

    if (!finished.done) {
      const blockers = await owner.query(
        `select pid, pg_blocking_pids(pid) as blocked_by, state, wait_event_type, left(query, 60) as q
           from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state is not null
          order by pid`
      );
      console.log('NG-617 pg_blocking_pids (hang):\n' + JSON.stringify(blockers.rows, null, 1));
      probe.killGroup();
      await probe.done.catch(() => {});
    }
    const ddlResult = await ddlState;
    await ddl.end().catch(() => {});

    expect(finished.done, 'rls:verify returns in bounded time (no lock cycle hang)').toBe(true);
    if (finished.done) {
      // The collision really happened: the first attempt hit the lock timeout and was measured again.
      expect(finished.r.out, finished.r.out.slice(-2000)).toContain('kilit bekleme zaman aşımı');
      expect(finished.r.out, finished.r.out.slice(-2000)).not.toContain('KİRACI İZOLASYONU UYGULANMIYOR');
      expect(finished.r.out, finished.r.out.slice(-2000)).toMatch(/okuma \(pozitif\): \S+ kendi kiracısı bağlamında \d+ satır/);
      expect(finished.r.status, finished.r.out.slice(-2000)).toBe(0);
    }
    expect(ddlResult, 'the queued DDL was granted once the probe let go').toBe('granted');
  }, PAUSE_WAIT_MS + HANG_AFTER_MS + 120_000);
});
