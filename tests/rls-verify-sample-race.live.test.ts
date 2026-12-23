import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';
import { holdTestDbLocks, INTAKE_DDL_LOCKS } from './helpers/test-db-lock';

/**
 * NG-601: rls:verify counted the populated tables on the owner connection BEFORE it opened the
 * shared snapshot, and picked the sample tenant only inside it. Rows committed away in between made
 * the snapshot see no sampled tenant, and the gate printed a red with no leak behind it.
 *
 * The count, the sample pick and the positive read now share one snapshot. This test makes the
 * window deterministic without forcing a sample: rls:verify pauses at the `snapshot` stage (after
 * the owner count, before the snapshot opens); the test commits the deletion of ITS OWN probe
 * tenant's AuditEvent rows; then the probe continues. A committed deletion before the snapshot is
 * visible to the whole measurement, so the probe must stay green and read a tenant that still has
 * rows (or, if none is left, fail closed, which this test does not exercise).
 *
 * The test never deletes another test's rows (the parallel live tests share the database).
 */
const SUITE = 'rls:verify sample pick after the probe tenant rows are deleted before the snapshot';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const OWNER_URL = envValue('DATABASE_URL');
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
/** The probe tenant of this file. Its AuditEvent rows are the ones deleted in the window. */
const RACE_TENANT = 'ng601-sample-race';
const RUN_WALL_MS = 170_000;
const PAUSE_WAIT_MS = 120_000;

const owner = new pg.Client({ connectionString: OWNER_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const HAS_DB = Boolean(OWNER_URL && RLS_URL) && (await owner.connect().then(() => true).catch(() => false));
if (!HAS_DB) skipOrFailInCi(SUITE, 'DATABASE_URL / DATABASE_URL_RLS_TEST is not set, or Postgres is unreachable');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Starts rls:verify with the pause seam (no forced sample: this is the production pick path). */
function startProbe(pauseFile: string): Promise<{ status: number | null; out: string }> {
  return new Promise((resolveRun, reject) => {
    // NG-617: own process group; the wall-clock kill below takes the node process under tsx too.
    const child = spawn(TSX, ['scripts/check-rls-live.ts', '--require-db'], {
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
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', reject);
    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }, RUN_WALL_MS);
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

describe.skipIf(!HAS_DB)('NG-601: ' + SUITE, () => {
  let releaseLocks: (() => Promise<void>) | undefined;
  let workDir = '';

  beforeAll(async () => {
    releaseLocks = await holdTestDbLocks(OWNER_URL!, INTAKE_DDL_LOCKS);
    workDir = mkdtempSync(join(tmpdir(), 'ng601-sample-'));
    await owner.query(
      `insert into "Tenant" (id, name, slug, country, "updatedAt") values ($1, 'ng601 race', $1, 'TR', now()) on conflict (id) do nothing`,
      [RACE_TENANT]
    );
    await owner.query(
      `insert into "AuditEvent" (id, "tenantId", type) select 'ng601-race-' || g, $1, 'ng601.race' from generate_series(1, 3) g on conflict (id) do nothing`,
      [RACE_TENANT]
    );
  }, 300_000);

  afterAll(async () => {
    await owner.query(`delete from "AuditEvent" where "tenantId" = $1`, [RACE_TENANT]).catch(() => {});
    await owner.query(`delete from "Tenant" where id = $1`, [RACE_TENANT]).catch(() => {});
    await owner.end().catch(() => {});
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    await releaseLocks?.();
  });

  it('keeps the probe green when the probe tenant rows are committed away between the count and the snapshot', async () => {
    const pauseFile = join(workDir, 'pause');
    // The pick stage is not part of this race: release it up front so the probe runs straight through.
    writeFileSync(`${pauseFile}.pick.go`, '');
    const probe = startProbe(pauseFile);

    await waitForFile(`${pauseFile}.snapshot.ready`, PAUSE_WAIT_MS);
    const deleted = await owner.query(`delete from "AuditEvent" where "tenantId" = $1`, [RACE_TENANT]);
    expect(deleted.rowCount ?? 0, 'the deletion really removed the probe tenant rows').toBe(3);
    writeFileSync(`${pauseFile}.snapshot.go`, '');

    const result = await probe;
    expect(result.out, result.out.slice(-2000)).not.toContain('ölçüm anında');
    expect(result.out, result.out.slice(-2000)).not.toContain('KİRACI İZOLASYONU UYGULANMIYOR');
    expect(result.out, result.out.slice(-2000)).toMatch(/okuma \(pozitif\): \S+ kendi kiracısı bağlamında \d+ satır/);
    expect(result.status, result.out.slice(-2000)).toBe(0);
  }, RUN_WALL_MS + PAUSE_WAIT_MS + 60_000);
});
