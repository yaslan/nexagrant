import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';
import { holdTestDbLocks, INTAKE_DDL_LOCKS } from './helpers/test-db-lock';

/**
 * NG-580: the read/write probe must not depend on a shared Tenant row. It used to pick
 * `select id from "Tenant" order by id limit 1` and write a ProvinceLeadRoute row that points at
 * it; a test that deletes that tenant between the read and the write made the probe fail with
 * `ProvinceLeadRoute_targetTenantId_fkey` (or a serialization failure, the same race seen from the
 * other side). This test reproduces that interleaving on purpose: a tenant with the smallest id is
 * created and deleted in a loop, with committed transactions, while the probe runs. The probe must
 * stay green, and no probe tenant may remain afterwards.
 */
const SUITE = 'rls:verify while a shared Tenant row is deleted and recreated';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const OWNER_URL = envValue('DATABASE_URL');
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
/** Sorts before every cuid, so `order by id limit 1` picks it whenever it is committed. */
const RACE_TENANT_ID = '0000ng580race';
const RUNS = 2;
/** SIGKILL wall of one `rls:verify` run (runProbe). The test budget below is derived from it. */
const RUN_WALL_MS = 170_000;
/** Budget for the whole test: every run can take its full wall, plus setup and cleanup. */
const TEST_TIMEOUT_MS = RUNS * RUN_WALL_MS + 60_000;

const owner = new pg.Client({ connectionString: OWNER_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const HAS_DB = Boolean(OWNER_URL && RLS_URL) && (await owner.connect().then(() => true).catch(() => false));
if (!HAS_DB) skipOrFailInCi(SUITE, 'DATABASE_URL / DATABASE_URL_RLS_TEST is not set, or Postgres is unreachable');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs the probe asynchronously (spawnSync would block the loop that drives the race). */
function runProbe(): Promise<{ status: number | null; out: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(TSX, ['scripts/check-rls-live.ts', '--require-db'], {
      cwd: REPO,
      env: { ...process.env, DATABASE_URL: RLS_URL, DATABASE_URL_RLS_TEST: RLS_URL, OWNER_DATABASE_URL: OWNER_URL },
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

/** Creates and deletes the smallest-id tenant in committed transactions until `stop` is set. */
async function raceTenant(stop: { done: boolean }): Promise<number> {
  const c = new pg.Client({ connectionString: OWNER_URL! });
  await c.connect();
  let cycles = 0;
  try {
    while (!stop.done) {
      await c.query(
        `insert into "Tenant" (id, name, slug, country, "updatedAt") values ($1, 'race', $1, 'TR', now()) on conflict (id) do nothing`,
        [RACE_TENANT_ID]
      );
      await sleep(30);
      await c.query(`delete from "Tenant" where id = $1`, [RACE_TENANT_ID]);
      cycles += 1;
    }
  } finally {
    await c.query(`delete from "Tenant" where id = $1`, [RACE_TENANT_ID]).catch(() => {});
    await c.end();
  }
  return cycles;
}

describe.skipIf(!HAS_DB)('NG-580: ' + SUITE, () => {
  // NG-575: the probe is a rls:verify measurement, so it runs under the intake DDL locks like every
  // other reader of these tables (INTAKE_DDL_LOCKS order); a policy-set file mutation can't land mid-run.
  let releaseLocks: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    releaseLocks = await holdTestDbLocks(OWNER_URL!, INTAKE_DDL_LOCKS);
  }, 300_000);

  afterAll(async () => {
    await owner.end().catch(() => {});
    await releaseLocks?.();
  });

  it('keeps the probe green and leaves no probe tenant behind', async () => {
    const before = await owner.query<{ n: number }>(`select count(*)::int as n from "Tenant" where id like 'rls-verify%'`);
    expect(before.rows[0]!.n, 'precondition: no probe tenant left over from an earlier run').toBe(0);

    for (let i = 1; i <= RUNS; i += 1) {
      const stop = { done: false };
      const racing = raceTenant(stop);
      let result: { status: number | null; out: string };
      try {
        result = await runProbe();
      } finally {
        stop.done = true;
      }
      const cycles = await racing;

      expect(cycles, `run ${i}: the race driver must have run while the probe did`).toBeGreaterThan(0);
      expect(result.out, `run ${i}`).not.toMatch(/violates foreign key constraint/);
      expect(result.out, `run ${i}`).not.toMatch(/could not serialize/);
      expect(result.out, `run ${i}`).not.toContain('KİRACI İZOLASYONU UYGULANMIYOR');
      expect(result.status, `run ${i}: ${result.out.slice(-1500)}`).toBe(0);
    }

    const after = await owner.query<{ n: number }>(`select count(*)::int as n from "Tenant" where id like 'rls-verify%' or id = $1`, [RACE_TENANT_ID]);
    expect(after.rows[0]!.n, 'probe tenants are rolled back with the probe').toBe(0);
  }, TEST_TIMEOUT_MS);
});
