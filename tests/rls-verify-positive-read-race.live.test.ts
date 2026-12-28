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
/** Probe tenants of this file. */
const RACE_A = 'ng584-race-a';
const RACE_B = 'ng584-race-b';
/** Tenant-scoped tables the race may use; the test seeds both (see beforeAll). */
const RACE_TABLES = ['"AiUsageLog"', '"AuditEvent"'] as const;
/**
 * The table the probe is forced to sample (RLS_VERIFY_TEST_SAMPLE, test seam in check-rls-live.ts).
 * Forced, because the production sample is the alphabetically first populated table: a parallel
 * live test's rows in e.g. AgencyInviteCode would otherwise take the sample to another tenant
 * (NG-584: red "expected { table: 'AgencyInviteCode' } to match { tenantId: 'ng584-race-a' }").
 */
const SAMPLED_TABLE = 'AuditEvent';

/** Inserts `n` rows of `tenantId` into one of RACE_TABLES, through the owner connection. */
async function seedRaceRows(client: pg.Client, table: (typeof RACE_TABLES)[number], tenantId: string, tag: string, n: number): Promise<void> {
  const prefix = `ng584-${table.replace(/"/g, '').toLowerCase()}-${tag}-`;
  if (table === '"AuditEvent"') {
    await client.query(
      `insert into "AuditEvent" (id, "tenantId", type) select $1 || g, $2, 'ng584.race' from generate_series(1, $3) g`,
      [prefix, tenantId, n]
    );
    return;
  }
  await client.query(
    `insert into "AiUsageLog" (id, "tenantId", module, purpose, provider, model, "promptHash", "inputTokens", "outputTokens", credits)
     select $1 || g, $2, 'RLSVERIFY', 'isolation_probe', 'probe', 'probe', 'probe', 0, 0, 0 from generate_series(1, $3) g`,
    [prefix, tenantId, n]
  );
}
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
        RLS_VERIFY_TEST_MODE: 'ng584-pause',
        RLS_VERIFY_TEST_SAMPLE: `${SAMPLED_TABLE}|${RACE_A}`,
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

/**
 * Waits for `path`. Returns 'exited' at once when `exited()` turns true first: the probe ended
 * before it wrote the file, so waiting out the timeout would only hold the locks for nothing.
 */
async function waitForFile(path: string, timeoutMs: number, exited: () => boolean): Promise<'ready' | 'exited'> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (exited()) return 'exited';
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await sleep(50);
  }
  return 'ready';
}

describe.skipIf(!HAS_DB)('NG-584: ' + SUITE, () => {
  // Same intake DDL locks as the other rls:verify live tests (NG-575): no policy-set mutation lands mid-run.
  let releaseLocks: (() => Promise<void>) | undefined;
  let workDir = '';

  beforeAll(async () => {
    releaseLocks = await holdTestDbLocks(OWNER_URL!, INTAKE_DDL_LOCKS);
    workDir = mkdtempSync(join(tmpdir(), 'ng584-pause-'));

    for (const id of [RACE_A, RACE_B]) {
      await owner.query(
        `insert into "Tenant" (id, name, slug, country, "updatedAt") values ($1, 'ng584 race', $1, 'TR', now()) on conflict (id) do nothing`,
        [id]
      );
    }
    // Tenant A has rows in both tables; the probe is forced to sample SAMPLED_TABLE for tenant A
    // (RLS_VERIFY_TEST_SAMPLE), so no other tenant's row counts decide the pick.
    for (const table of RACE_TABLES) {
      await seedRaceRows(owner, table, RACE_A, 'a', 3);
      await seedRaceRows(owner, table, RACE_B, 'b', 1);
    }
  }, 300_000);

  afterAll(async () => {
    for (const table of RACE_TABLES) {
      await owner.query(`delete from ${table} where "tenantId" in ($1, $2)`, [RACE_A, RACE_B]).catch(() => {});
    }
    await owner.query(`delete from "Tenant" where id in ($1, $2)`, [RACE_A, RACE_B]).catch(() => {});
    await owner.end().catch(() => {});
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    await releaseLocks?.();
  });

  it('keeps the positive read green when the sampled tenant rows are deleted after the pick', async () => {
    const pauseFile = join(workDir, 'pause');
    const probe = startProbe(pauseFile);
    // Set when the probe process ends, whatever the reason: a probe that exits before the pick
    // stage never writes pick.ready, and the wait below must notice that at once.
    const state: { ended: boolean } = { ended: false };
    probe.then(
      () => (state.ended = true),
      () => (state.ended = true)
    );

    // This test races the pick, not the snapshot: release the snapshot stage at once (the probe
    // waits at it whenever the seam is set), then pause only at the pick stage.
    writeFileSync(`${pauseFile}.snapshot.go`, '');
    const outcome = await waitForFile(`${pauseFile}.pick.ready`, PAUSE_WAIT_MS, () => state.ended);
    if (outcome === 'exited') {
      const early = await probe;
      expect.fail(
        `rls:verify exited (status ${early.status}) before the pick stage; no pick.ready was written.\n${early.out.slice(-2000)}`
      );
    }
    const sample = JSON.parse(readFileSync(`${pauseFile}.pick.ready`, 'utf8')) as { table: string; tenantId: string } | null;
    expect(sample, 'the probe picked a sample table').not.toBeNull();
    expect(sample, 'precondition: the forced sample is the race table for tenant A').toMatchObject({
      table: SAMPLED_TABLE,
      tenantId: RACE_A,
    });
    const sampled = `"${sample!.table}"`;
    expect(RACE_TABLES, 'the sampled table is one the test seeded').toContain(sampled);

    // The race: the sampled tenant's rows are committed away after the pick, before the positive read.
    const deleted = await owner.query(`delete from ${sampled} where "tenantId" = $1`, [RACE_A]);
    expect(deleted.rowCount ?? 0, 'the deletion really removed the sampled rows').toBeGreaterThan(0);

    writeFileSync(`${pauseFile}.pick.go`, '');
    const result = await probe;

    expect(result.out, result.out.slice(-2000)).not.toContain('DOĞRU kiracı bağlamında da 0 satır');
    expect(result.out, result.out.slice(-2000)).not.toContain('KİRACI İZOLASYONU UYGULANMIYOR');
    expect(result.out, result.out.slice(-2000)).toMatch(new RegExp(`okuma \\(pozitif\\): ${sample!.table} kendi kiracısı bağlamında \\d+ satır`));
    expect(result.status, result.out.slice(-2000)).toBe(0);
  }, RUN_WALL_MS + PAUSE_WAIT_MS + 60_000);
});
