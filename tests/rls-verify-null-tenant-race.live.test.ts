import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';
import { holdTestDbLocks, INTAKE_DDL_LOCKS } from './helpers/test-db-lock';

/**
 * NG-584 review finding 1: populatedTables() counts the sampled table on the owner connection; the
 * positive-read tenant is picked later, in the shared snapshot. If every non-null row of that table
 * is committed away in between, the pick finds no tenant. The probe then must FAIL (measurement
 * invalid, nothing proven). Before the fix it skipped the check silently and rls:verify stayed green.
 *
 * The test pauses at the `snapshot` stage (after the owner count, before the snapshot) and deletes the
 * non-null rows of the sampled table. The rows are backed up first and restored afterwards, because
 * the test DB is shared by the other live tests of the same gate run.
 */
const SUITE = 'rls:verify fails the measurement when the sampled tenant rows are gone before the snapshot';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const OWNER_URL = envValue('DATABASE_URL');
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const RUN_WALL_MS = 170_000;
const PAUSE_WAIT_MS = 120_000;

const owner = new pg.Client({ connectionString: OWNER_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const HAS_DB = Boolean(OWNER_URL && RLS_URL) && (await owner.connect().then(() => true).catch(() => false));
if (!HAS_DB) skipOrFailInCi(SUITE, 'DATABASE_URL / DATABASE_URL_RLS_TEST is not set, or Postgres is unreachable');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Starts rls:verify with the snapshot-stage seam; resolves with its exit status and output. */
function startProbe(pauseFile: string): Promise<{ status: number | null; out: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(TSX, ['scripts/check-rls-live.ts', '--require-db'], {
      cwd: REPO,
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
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', reject);
    const timer = setTimeout(() => child.kill('SIGKILL'), RUN_WALL_MS);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolveRun({ status, out });
    });
  });
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await sleep(50);
  }
}

describe.skipIf(!HAS_DB)('NG-584: ' + SUITE, () => {
  let releaseLocks: (() => Promise<void>) | undefined;
  let workDir = '';
  /** Set once the rows are deleted; afterAll restores them from `backup`. */
  let backup: { table: string; name: string } | null = null;

  beforeAll(async () => {
    releaseLocks = await holdTestDbLocks(OWNER_URL!, INTAKE_DDL_LOCKS);
    workDir = mkdtempSync(join(tmpdir(), 'ng584-null-'));
  }, 300_000);

  afterAll(async () => {
    if (backup) {
      await owner.query(`insert into "${backup.table}" select * from ${backup.name}`).catch(() => {});
      await owner.query(`drop table if exists ${backup.name}`).catch(() => {});
    }
    await owner.end().catch(() => {});
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    await releaseLocks?.();
  });

  it('fails the probe (measurement invalid) instead of passing when no tenant row is left at the snapshot', async () => {
    const pauseFile = join(workDir, 'pause');
    const probe = startProbe(pauseFile);

    await waitForFile(`${pauseFile}.snapshot.ready`, PAUSE_WAIT_MS);
    const sample = JSON.parse(readFileSync(`${pauseFile}.snapshot.ready`, 'utf8')) as { table: string };
    expect(sample.table, 'the probe sampled a table').toMatch(/^[A-Za-z]+$/);

    // The race: every non-null row of the sampled table is committed away after the owner count.
    const name = `ng584_null_bak_${sample.table.toLowerCase()}`;
    await owner.query(`drop table if exists ${name}`);
    await owner.query(`create table ${name} as select * from "${sample.table}" where "tenantId" is not null`);
    backup = { table: sample.table, name };
    const deleted = await owner.query(`delete from "${sample.table}" where "tenantId" is not null`);
    expect(deleted.rowCount ?? 0, 'the deletion really removed the sampled rows').toBeGreaterThan(0);

    writeFileSync(`${pauseFile}.snapshot.go`, '');
    const result = await probe;

    expect(result.out, result.out.slice(-2000)).toContain(`${sample.table}: ölçüm anında`);
    expect(result.out, result.out.slice(-2000)).toContain('ölçüm geçersiz');
    expect(result.status, result.out.slice(-2000)).not.toBe(0);
  }, RUN_WALL_MS + PAUSE_WAIT_MS + 60_000);
});
