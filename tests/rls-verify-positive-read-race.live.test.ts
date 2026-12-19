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
 * NG-584: rls:verify picked the sampled tenant (populatedTables, owner connection) and then ran the
 * positive read (probeIsolation §2, app-role connection) in a separate moment. Rows of that tenant
 * committed away in between made the read count 0 and the gate printed "DOĞRU kiracı bağlamında
 * da 0 satır ... izolasyon uygulanmıyor" with no leak behind it.
 *
 * This test makes that window deterministic. rls:verify is started with RLS_VERIFY_TEST_PAUSE_FILE;
 * it pauses right after the tenant pick. The test then commits the deletion of the picked tenant's
 * AuditEvent rows and only afterwards lets the probe continue. Before the fix the positive read sees
 * 0 rows (red). After the fix the pick and the read share one snapshot, so the committed deletion
 * is invisible to both and the probe stays green. The rls:verify exit code is the assertion.
 */
const SUITE = 'rls:verify positive read after the sampled tenant rows are deleted';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const OWNER_URL = envValue('DATABASE_URL');
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
/** Probe tenants of this file. `RACE_A` must be the busiest tenant in AuditEvent (the sample). */
const RACE_A = 'ng584-race-a';
const RACE_B = 'ng584-race-b';
const RUN_WALL_MS = 170_000;
const PAUSE_WAIT_MS = 120_000;

const owner = new pg.Client({ connectionString: OWNER_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const HAS_DB = Boolean(OWNER_URL && RLS_URL) && (await owner.connect().then(() => true).catch(() => false));
if (!HAS_DB) skipOrFailInCi(SUITE, 'DATABASE_URL / DATABASE_URL_RLS_TEST is not set, or Postgres is unreachable');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Starts rls:verify with the pause seam; resolves with its exit code and output when it ends. */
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
  // Same intake DDL locks as the other rls:verify live tests (NG-575): no policy-set mutation lands mid-run.
  let releaseLocks: (() => Promise<void>) | undefined;
  let workDir = '';

  beforeAll(async () => {
    releaseLocks = await holdTestDbLocks(OWNER_URL!, INTAKE_DDL_LOCKS);
    workDir = mkdtempSync(join(tmpdir(), 'ng584-pause-'));

    // Tenant A gets more AuditEvent rows than any existing tenant, so the probe samples it.
    const { rows } = await owner.query<{ m: number }>(
      `select coalesce(max(c), 0)::int as m from (select count(*) as c from "AuditEvent" where "tenantId" is not null and "tenantId" not in ($1, $2) group by "tenantId") x`,
      [RACE_A, RACE_B]
    );
    const aRows = (rows[0]?.m ?? 0) + 2;
    for (const id of [RACE_A, RACE_B]) {
      await owner.query(
        `insert into "Tenant" (id, name, slug, country, "updatedAt") values ($1, 'ng584 race', $1, 'TR', now()) on conflict (id) do nothing`,
        [id]
      );
    }
    await owner.query(
      `insert into "AuditEvent" (id, "tenantId", type) select 'ng584-a-' || g, $1, 'ng584.race' from generate_series(1, $2) g`,
      [RACE_A, aRows]
    );
    await owner.query(`insert into "AuditEvent" (id, "tenantId", type) values ('ng584-b-1', $1, 'ng584.race')`, [RACE_B]);
  }, 300_000);

  afterAll(async () => {
    await owner.query(`delete from "AuditEvent" where "tenantId" in ($1, $2)`, [RACE_A, RACE_B]).catch(() => {});
    await owner.query(`delete from "Tenant" where id in ($1, $2)`, [RACE_A, RACE_B]).catch(() => {});
    await owner.end().catch(() => {});
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    await releaseLocks?.();
  });

  it('keeps the positive read green when the sampled tenant rows are deleted after the pick', async () => {
    const pauseFile = join(workDir, 'pause');
    const probe = startProbe(pauseFile);

    await waitForFile(`${pauseFile}.ready`, PAUSE_WAIT_MS);
    const sample = JSON.parse(readFileSync(`${pauseFile}.ready`, 'utf8')) as { table: string; tenantId: string } | null;
    expect(sample, 'the probe picked a sample table').not.toBeNull();
    expect(sample, 'precondition: the probe samples AuditEvent for tenant A (earlier tables must be empty)').toMatchObject({
      table: 'AuditEvent',
      tenantId: RACE_A,
    });

    // The race: the sampled tenant's rows are committed away after the pick, before the positive read.
    const deleted = await owner.query(`delete from "AuditEvent" where "tenantId" = $1`, [RACE_A]);
    expect(deleted.rowCount ?? 0, 'the deletion really removed the sampled rows').toBeGreaterThan(0);

    writeFileSync(`${pauseFile}.go`, '');
    const result = await probe;

    expect(result.out, result.out.slice(-2000)).not.toContain('DOĞRU kiracı bağlamında da 0 satır');
    expect(result.out, result.out.slice(-2000)).not.toContain('KİRACI İZOLASYONU UYGULANMIYOR');
    expect(result.out, result.out.slice(-2000)).toMatch(/okuma \(pozitif\): AuditEvent kendi kiracısı bağlamında \d+ satır/);
    expect(result.status, result.out.slice(-2000)).toBe(0);
  }, RUN_WALL_MS + PAUSE_WAIT_MS + 60_000);
});
