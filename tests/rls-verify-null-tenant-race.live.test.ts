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
 * NG-584 review finding 1: the probe counts the sampled tenant on the owner connection, and picks
 * the positive-read tenant later, in the shared snapshot. If every row of that tenant is committed
 * away in between, the pick finds no tenant. The probe then must FAIL (measurement invalid, nothing
 * proven). Before the fix it skipped the check silently and rls:verify stayed green.
 *
 * The test owns one tenant (NULL_TENANT) and forces the probe's sample onto it
 * (RLS_VERIFY_TEST_SAMPLE). It pauses at the `snapshot` stage and deletes ONLY that tenant's rows.
 * It never touches another tenant's rows: the other live tests of the same gate run share the DB
 * (an earlier version deleted every non-null row of the sampled table and broke agency-invite).
 */
const SUITE = 'rls:verify fails the measurement when the sampled tenant rows are gone before the snapshot';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const OWNER_URL = envValue('DATABASE_URL');
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const RUN_WALL_MS = 170_000;
const PAUSE_WAIT_MS = 120_000;
/** The table the probe is forced to sample, and the tenant whose rows the test removes. */
const SAMPLED_TABLE = 'AuditEvent';
const NULL_TENANT = 'ng584-null-t';

const owner = new pg.Client({ connectionString: OWNER_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const HAS_DB = Boolean(OWNER_URL && RLS_URL) && (await owner.connect().then(() => true).catch(() => false));
if (!HAS_DB) skipOrFailInCi(SUITE, 'DATABASE_URL / DATABASE_URL_RLS_TEST is not set, or Postgres is unreachable');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Starts rls:verify with the seams: the sample is forced onto NULL_TENANT, the snapshot stage pauses. */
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
        RLS_VERIFY_TEST_SAMPLE: `${SAMPLED_TABLE}|${NULL_TENANT}`,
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

  beforeAll(async () => {
    releaseLocks = await holdTestDbLocks(OWNER_URL!, INTAKE_DDL_LOCKS);
    workDir = mkdtempSync(join(tmpdir(), 'ng584-null-'));
    await owner.query(
      `insert into "Tenant" (id, name, slug, country, "updatedAt") values ($1, 'ng584 null', $1, 'TR', now()) on conflict (id) do nothing`,
      [NULL_TENANT]
    );
    await owner.query(
      `insert into "AuditEvent" (id, "tenantId", type) select 'ng584-null-' || g, $1, 'ng584.null' from generate_series(1, 2) g on conflict (id) do nothing`,
      [NULL_TENANT]
    );
  }, 300_000);

  afterAll(async () => {
    await owner.query(`delete from "AuditEvent" where "tenantId" = $1`, [NULL_TENANT]).catch(() => {});
    await owner.query(`delete from "Tenant" where id = $1`, [NULL_TENANT]).catch(() => {});
    await owner.end().catch(() => {});
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    await releaseLocks?.();
  });

  it('fails the probe (measurement invalid) instead of passing when no tenant row is left at the snapshot', async () => {
    const pauseFile = join(workDir, 'pause');
    const probe = startProbe(pauseFile);

    await waitForFile(`${pauseFile}.snapshot.ready`, PAUSE_WAIT_MS);
    const sample = JSON.parse(readFileSync(`${pauseFile}.snapshot.ready`, 'utf8')) as { table: string };
    expect(sample.table, 'the forced sample is the table the test seeded').toBe(SAMPLED_TABLE);

    // The race: every row of the sampled tenant is committed away after the owner count.
    const deleted = await owner.query(`delete from "${SAMPLED_TABLE}" where "tenantId" = $1`, [NULL_TENANT]);
    expect(deleted.rowCount ?? 0, 'the deletion really removed the sampled rows').toBeGreaterThan(0);

    writeFileSync(`${pauseFile}.snapshot.go`, '');
    const result = await probe;

    expect(result.out, result.out.slice(-2000)).toContain(`${sample.table}: ölçüm anında`);
    expect(result.out, result.out.slice(-2000)).toContain('ölçüm geçersiz');
    expect(result.status, result.out.slice(-2000)).not.toBe(0);
  }, RUN_WALL_MS + PAUSE_WAIT_MS + 60_000);
});
