import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';
import { INTAKE_DDL_LOCKS, INTAKE_LOCK_WAIT_MS, MIGRATION_OWNER_CHAIN_LOCK, withTestDbLock, withTestDbLocks } from './helpers/test-db-lock';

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
 *
 * Runs on a database this file creates (as RUNBOOK §4 does) and drops. These cases hold table locks
 * for seconds; on the shared database that made another live test's AuditEvent insert wait
 * (m8-outreach-send-outbox saw `lock_wait`).
 */
const SUITE = 'rls:verify lock cycle: a DDL queued behind the open snapshot';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const OWNER_URL = envValue('DATABASE_URL');
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const SYSTEM_URL = envValue('DATABASE_URL_SYSTEM');
const PRISMA = join(REPO, 'node_modules/.bin/prisma');
const DB = `ng617lock_${Date.now()}_${randomUUID().slice(0, 8)}`;
/** One setup step (push, roles, policies, migrations, seed) may not take longer than this. */
const SETUP_STEP_MS = 240_000;
const PAUSE_WAIT_MS = 120_000;
/** A probe still running after this long is the hang. A bounded fixed probe finishes well before it. */
const HANG_AFTER_MS = 120_000;
const QUEUE_WAIT_MS = 30_000;

function onDatabase(url: string, database: string): string {
  const next = new URL(url);
  next.pathname = `/${database}`;
  return next.toString();
}

const admin = new pg.Client({ connectionString: OWNER_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const HAS_DB =
  Boolean(OWNER_URL && RLS_URL && SYSTEM_URL) && (await admin.connect().then(() => true).catch(() => false));
if (!HAS_DB) skipOrFailInCi(SUITE, 'DATABASE_URL / DATABASE_URL_RLS_TEST / DATABASE_URL_SYSTEM is not set, or Postgres is unreachable');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * NG-646 R-1: the probe run of one test happens under the intake locks the privilege file holds while it
 * makes its privileged probe role. Taken per test, around the probe only; the setup above is not under them.
 */
const underIntake = <T,>(fn: () => Promise<T>): Promise<T> => withTestDbLocks(OWNER_URL!, INTAKE_DDL_LOCKS, fn);
const quoteIdent = (id: string): string => `"${id.replace(/"/g, '""')}"`;

type ProbeRun = { status: number | null; out: string };
type Started = { done: Promise<ProbeRun>; output: () => string; killGroup: () => void };

/**
 * Starts a command on this file's database, in its own process group, so that killing the group also
 * ends the tsx child and the node process it starts. Killing only the direct child is what left a
 * probe running for 16 minutes with its lock held (NG-617 evidence).
 */
function start(bin: string, args: string[], extraEnv: Record<string, string> = {}): Started {
  let child: ChildProcess | undefined;
  let out = '';
  const done = new Promise<ProbeRun>((resolveRun, reject) => {
    child = spawn(bin, args, {
      cwd: REPO,
      detached: true,
      env: {
        ...process.env,
        DATABASE_URL: onDatabase(OWNER_URL!, DB),
        DATABASE_URL_RLS_TEST: onDatabase(RLS_URL!, DB),
        OWNER_DATABASE_URL: onDatabase(OWNER_URL!, DB),
        DATABASE_URL_SYSTEM: onDatabase(SYSTEM_URL!, DB),
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', reject);
    child.on('close', (status) => resolveRun({ status, out }));
  });
  // A test that fails before it awaits `done` must not leave an unhandled rejection behind.
  done.catch(() => {});
  return {
    done,
    output: () => out,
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

/** rls:verify as `ops.sh` runs it: DATABASE_URL is the app role, the row counts come from the owner. */
const startProbe = (pauseFile: string, extraEnv: Record<string, string> = {}): Started =>
  start(TSX, ['scripts/check-rls-live.ts', '--require-db'], {
    DATABASE_URL: onDatabase(RLS_URL!, DB),
    RLS_VERIFY_TEST_PAUSE_FILE: pauseFile,
    RLS_VERIFY_TEST_MODE: 'ng584-pause',
    ...extraEnv,
  });

async function must(bin: string, args: string[], extraEnv: Record<string, string> = {}): Promise<void> {
  const step = start(bin, args, extraEnv);
  const timer = setTimeout(step.killGroup, SETUP_STEP_MS);
  const r = await step.done.finally(() => clearTimeout(timer));
  if (r.status !== 0) throw new Error(`${args.join(' ')} exited ${r.status}: ${r.out.slice(-3000)}`);
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await sleep(50);
  }
}

/**
 * Runs on every way out of a test, a failed wait or expect included: no probe process, no exported
 * snapshot and no table lock outlives it. Killing a group that already ended is a no-op.
 */
async function stopAll(probe: Started, ddl: pg.Client): Promise<void> {
  probe.killGroup();
  await probe.done.catch(() => {});
  await ddl.end().catch(() => {});
}

/** Shortened lock wait of the probe in the cases below (RLS_VERIFY_TEST_LOCK_TIMEOUT_MS). */
const SHORT_LOCK_TIMEOUT_MS = '500';

/**
 * PR #673 review (B-1, B-2, Ö-1): a DDL that holds its lock LONGER than the probe's lock wait. Each
 * measurement on a shared snapshot must roll back and start again, then end green. `share` is the
 * lock CREATE INDEX takes: the counts pass and only the probe's own INSERT waits, inside a helper
 * that turns errors into text.
 */
const LONG_LOCKS = [
  { stage: 'null-rows', mode: 'access exclusive', label: 'okuma (NULL, pozitif)' },
  { stage: 'scope-table', mode: 'access exclusive', label: 'sistem kapsamı okuma ölçümü' },
  { stage: 'scope-table', mode: 'share', label: 'sistem kapsamı okuma ölçümü' },
  { stage: 'purposes', mode: 'access exclusive', label: 'system scope (yazma ve okuma ölçümü)' },
  { stage: 'purposes', mode: 'share', label: 'system scope (yazma ve okuma ölçümü)' },
  { stage: 'expert-directory', mode: 'access exclusive', label: 'uzman dizini (system_scope)' },
] as const;

describe.skipIf(!HAS_DB)('NG-617: ' + SUITE, () => {
  let created = false;
  let owner: pg.Client | undefined;
  let workDir = '';

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'ng617-lock-cycle-'));
    await admin.query(`CREATE DATABASE "${DB}"`);
    created = true;
    await must(PRISMA, ['db', 'push']);
    await must(TSX, ['scripts/setup-rls-role.ts']);
    await must(TSX, ['scripts/apply-rls.ts']);
    // apply-migrations refuses while migration-owner-chain.live holds its role-wide setting.
    await withTestDbLock(OWNER_URL!, MIGRATION_OWNER_CHAIN_LOCK, async () => must('scripts/apply-migrations.sh', []));
    await must(TSX, ['scripts/apply-rls.ts']);
    await must(TSX, ['prisma/seed.ts'], { SEED_DEMO: 'true' });
    owner = new pg.Client({ connectionString: onDatabase(OWNER_URL!, DB) });
    await owner.connect();
    // The NULL-row control runs only on a table with a tenant row AND a tenantless row.
    await owner.query(
      `insert into "AuditEvent" (id, "tenantId", type)
       (select 'ng617-own', id, 'ng617.lock' from "Tenant" order by id limit 1) union all select 'ng617-null', null, 'ng617.lock'`
    );
  }, 1_200_000);

  afterAll(async () => {
    await owner?.end().catch(() => {});
    if (created) await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
    await admin.end();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  it('returns in bounded time when a DDL is queued behind the snapshot on the sampled table', () => underIntake(async () => {
    const pauseFile = join(workDir, 'pause');
    // The snapshot stage is not part of this collision: release it up front.
    writeFileSync(`${pauseFile}.snapshot.go`, '');
    const ddl = new pg.Client({ connectionString: onDatabase(OWNER_URL!, DB) });
    const probe = startProbe(pauseFile);
    try {
      await waitForFile(`${pauseFile}.pick.ready`, PAUSE_WAIT_MS);
      const { table } = JSON.parse(readFileSync(`${pauseFile}.pick.ready`, 'utf8')) as { table: string };

      // The DDL: ACCESS EXCLUSIVE on the sampled table, the lock class DROP TRIGGER takes. It queues
      // behind the owner's ACCESS SHARE. Released (rolled back) the moment it is granted, so a retry
      // of the probe can run.
      await ddl.connect();
      const ddlPid = (await ddl.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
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
          await owner!.query<{ n: number }>(
            `select count(*)::int as n from pg_stat_activity where pid = $1 and wait_event_type = 'Lock'`,
            [ddlPid]
          )
        ).rows[0]?.n ?? 0;
        if (queued === 0) await sleep(50);
      }
      expect(queued, 'the DDL really queued behind the snapshot').toBe(1);

      // NG-620: everyone else who reads the table now queues behind the DDL, for as long as the probe
      // waits. The app's transactions end after 5 s (Prisma's default), so this wait must stay below it.
      const bystander = new pg.Client({ connectionString: onDatabase(OWNER_URL!, DB) });
      await bystander.connect();
      const queuedAt = performance.now();
      const bystanderWait = bystander
        .query(`select 1 from ${quoteIdent(table)} limit 1`)
        .then(() => performance.now() - queuedAt)
        .finally(() => bystander.end().catch(() => {}));
      bystanderWait.catch(() => {});
      writeFileSync(`${pauseFile}.pick.go`, '');

      const finished = await Promise.race([
        probe.done.then((r) => ({ done: true as const, r })),
        sleep(HANG_AFTER_MS).then(() => ({ done: false as const })),
      ]);

      if (!finished.done) {
        const blockers = await owner!.query(
          `select pid, pg_blocking_pids(pid) as blocked_by, state, wait_event_type, left(query, 60) as q
             from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state is not null
            order by pid`
        );
        console.log('NG-617 pg_blocking_pids (hang):\n' + JSON.stringify(blockers.rows, null, 1));
        probe.killGroup();
        await probe.done.catch(() => {});
      }
      const ddlResult = await ddlState;

      expect(finished.done, 'rls:verify returns in bounded time (no lock cycle hang)').toBe(true);
      if (finished.done) {
        // The collision really happened: the first attempt hit the lock timeout and was measured again.
        expect(finished.r.out, finished.r.out.slice(-2000)).toContain('kilit bekleme zaman aşımı');
        expect(finished.r.out, finished.r.out.slice(-2000)).not.toContain('KİRACI İZOLASYONU UYGULANMIYOR');
        expect(finished.r.out, finished.r.out.slice(-2000)).toMatch(/okuma \(pozitif\): \S+ kendi kiracısı bağlamında \d+ satır/);
        expect(finished.r.status, finished.r.out.slice(-2000)).toBe(0);
      }
      expect(await bystanderWait, 'another session waited longer than an app transaction may last').toBeLessThan(5_000);
      expect(ddlResult, 'the queued DDL was granted once the probe let go').toBe('granted');
    } finally {
      await stopAll(probe, ddl);
    }
  }), PAUSE_WAIT_MS + HANG_AFTER_MS + 120_000 + INTAKE_LOCK_WAIT_MS);

  it.each(LONG_LOCKS)('measures again when a $mode lock outlasts the lock wait ($stage)', ({ stage, mode, label }) => underIntake(async () => {
    const pauseFile = join(workDir, `long-${stage}-${mode.replace(' ', '-')}`);
    writeFileSync(`${pauseFile}.snapshot.go`, '');
    writeFileSync(`${pauseFile}.pick.go`, '');
    const ddl = new pg.Client({ connectionString: onDatabase(OWNER_URL!, DB) });
    const probe = startProbe(pauseFile, {
      RLS_VERIFY_TEST_LOCK_STAGE: stage,
      RLS_VERIFY_TEST_LOCK_TIMEOUT_MS: SHORT_LOCK_TIMEOUT_MS,
    });
    let ended = false;
    void probe.done.finally(() => (ended = true)).catch(() => {});
    try {
      await waitForFile(`${pauseFile}.${stage}.ready`, PAUSE_WAIT_MS);
      const { table } = JSON.parse(readFileSync(`${pauseFile}.${stage}.ready`, 'utf8')) as { table: string };
      await ddl.connect();
      await ddl.query(`set lock_timeout = '${QUEUE_WAIT_MS}ms'`);
      await ddl.query('begin');
      await ddl.query(`lock table ${quoteIdent(table)} in ${mode} mode`);
      writeFileSync(`${pauseFile}.${stage}.go`, '');

      // The lock is held until the probe reports the timeout (or ends): it always outlasts the wait.
      const retried = `${label}: kilit bekleme zaman aşımı (deneme 1/`;
      const deadline = Date.now() + QUEUE_WAIT_MS;
      while (!ended && !probe.output().includes(retried) && Date.now() < deadline) await sleep(50);
      await ddl.query('rollback');

      const result = await Promise.race([probe.done, sleep(HANG_AFTER_MS).then(() => null)]);
      const tail = probe.output().slice(-2000);
      expect(result, `rls:verify returns in bounded time\n${tail}`).not.toBeNull();
      expect(probe.output(), tail).toContain(retried);
      expect(result?.status, tail).toBe(0);
    } finally {
      await stopAll(probe, ddl);
    }
  }), PAUSE_WAIT_MS + HANG_AFTER_MS + 120_000 + INTAKE_LOCK_WAIT_MS);

  /** The probe paused at the `expert-directory` stage, with the short lock wait. */
  const pausedAtDirectory = async (name: string): Promise<{ probe: Started; go: () => void }> => {
    const pauseFile = join(workDir, name);
    writeFileSync(`${pauseFile}.snapshot.go`, '');
    writeFileSync(`${pauseFile}.pick.go`, '');
    const probe = startProbe(pauseFile, {
      RLS_VERIFY_TEST_LOCK_STAGE: 'expert-directory',
      RLS_VERIFY_TEST_LOCK_TIMEOUT_MS: SHORT_LOCK_TIMEOUT_MS,
    });
    try {
      await waitForFile(`${pauseFile}.expert-directory.ready`, PAUSE_WAIT_MS);
    } catch (e) {
      probe.killGroup();
      throw e;
    }
    return { probe, go: () => writeFileSync(`${pauseFile}.expert-directory.go`, '') };
  };
  const endOf = async (probe: Started): Promise<ProbeRun> => {
    const result = await Promise.race([probe.done, sleep(HANG_AFTER_MS).then(() => null)]);
    expect(result, `rls:verify returns in bounded time\n${probe.output().slice(-2000)}`).not.toBeNull();
    return result!;
  };
  const DIRECTORY = 'uzman dizini (system_scope)';

  it('NG-620: is red when the lock outlasts every attempt', () => underIntake(async () => {
    const ddl = new pg.Client({ connectionString: onDatabase(OWNER_URL!, DB) });
    const { probe, go } = await pausedAtDirectory('ng620-forever');
    let ended = false;
    void probe.done.finally(() => (ended = true)).catch(() => {});
    try {
      await ddl.connect();
      await ddl.query('begin');
      await ddl.query('lock table "ExpertPreRegistration" in share mode');
      go();
      // The later probes write the same table with no lock timeout: they wait for as long as the DDL
      // holds it. A wait longer than the retry's own bound is therefore one of them, and proves that all
      // ten attempts are over. Only then is the lock released.
      // NG-633: the wait is timed here, on the monotonic clock, from the first poll that saw it. waitstart
      // only tells one wait from the next: `clock_timestamp() - waitstart` follows the wall clock, and a
      // host step of +2.9 s made a 500 ms wait look past the bound (the lock was released at attempt 3).
      const firstSeen = new Map<string, number>();
      const deadline = Date.now() + HANG_AFTER_MS;
      let pastRetries = false;
      while (!pastRetries && !ended && Date.now() < deadline) {
        const { rows } = await owner!.query<{ wait: string }>(
          `select pid || ' ' || waitstart as wait from pg_locks
            where relation = '"ExpertPreRegistration"'::regclass and not granted and waitstart is not null`
        );
        const seenAt = performance.now();
        for (const { wait } of rows) {
          if (!firstSeen.has(wait)) firstSeen.set(wait, seenAt);
          if (seenAt - firstSeen.get(wait)! > 4 * Number(SHORT_LOCK_TIMEOUT_MS)) pastRetries = true;
        }
        if (!pastRetries) await sleep(50);
      }
      expect(pastRetries, probe.output().slice(-2000)).toBe(true);
      await ddl.query('rollback');
      const { status, out } = await endOf(probe);
      expect(out, out.slice(-2000)).toMatch(/uzman dizini \(system_scope\): 10 denemenin hepsinde .*izolasyon KANITLANMADI/);
      expect(status, out.slice(-2000)).toBe(1);
    } finally {
      await stopAll(probe, ddl);
    }
  }), PAUSE_WAIT_MS + HANG_AFTER_MS + 60_000 + INTAKE_LOCK_WAIT_MS);

  it('NG-620: a lock timeout on a write through the view is measured again, not counted as a refusal', () => underIntake(async () => {
    const ddl = new pg.Client({ connectionString: onDatabase(OWNER_URL!, DB) });
    const { probe, go } = await pausedAtDirectory('ng620-view');
    let ended = false;
    void probe.done.finally(() => (ended = true)).catch(() => {});
    try {
      await ddl.connect();
      // CREATE TRIGGER locks the view alone (SHARE ROW EXCLUSIVE): the probe's reads and its inserts
      // into the base table pass, and only its write through the view waits.
      await ddl.query('begin');
      await ddl.query(`create function ng620_noop() returns trigger language plpgsql as 'begin return null; end'`);
      await ddl.query('create trigger ng620_lock instead of update on "ExpertDirectoryEntry" for each row execute function ng620_noop()');
      go();
      const retried = `${DIRECTORY}: kilit bekleme zaman aşımı (deneme 1/`;
      const deadline = Date.now() + QUEUE_WAIT_MS;
      while (!ended && !probe.output().includes(retried) && Date.now() < deadline) await sleep(50);
      await ddl.query('rollback');
      const { status, out } = await endOf(probe);
      expect(out, out.slice(-2000)).toContain(retried);
      expect(out).not.toMatch(/reddedildi \(.*lock timeout/);
      expect(status, out.slice(-2000)).toBe(0);
    } finally {
      await stopAll(probe, ddl);
    }
  }), PAUSE_WAIT_MS + HANG_AFTER_MS + 60_000 + INTAKE_LOCK_WAIT_MS);

  it('NG-620: a write through the view that fails for another reason is red, not a refusal', () => underIntake(async () => {
    // The probe's write reaches the trigger and fails there with a deadlock code.
    await owner!.query(`create function ng620_deadlock() returns trigger language plpgsql as $$begin raise exception 'ng620' using errcode = '40P01'; end$$`);
    await owner!.query('create trigger ng620_fail instead of update on "ExpertDirectoryEntry" for each row execute function ng620_deadlock()');
    await owner!.query('grant execute on function ng620_deadlock() to fabrika_system');
    await owner!.query('revoke execute on function ng620_deadlock() from public');
    await owner!.query('grant update on "ExpertDirectoryEntry" to fabrika_system');
    try {
      const probe = start(TSX, ['scripts/check-rls-live.ts', '--require-db'], { DATABASE_URL: onDatabase(RLS_URL!, DB) });
      try {
        const { status, out } = await endOf(probe);
        expect(out, out.slice(-2000)).toContain('ExpertDirectoryEntry UPDATE beklenmeyen hatayla düştü (40P01: ng620)');
        expect(status, out.slice(-2000)).toBe(1);
      } finally {
        probe.killGroup();
      }
    } finally {
      await owner!.query('revoke update on "ExpertDirectoryEntry" from fabrika_system');
      await owner!.query('drop function ng620_deadlock() cascade');
    }
  }), HANG_AFTER_MS + 60_000 + INTAKE_LOCK_WAIT_MS);
});
