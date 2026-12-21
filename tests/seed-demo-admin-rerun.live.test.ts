import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { isLocalDbUrl, isThrowawayDbName, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-601 review B-1 — the demo admin seat must re-seed over a database an older run already
 * seeded. That older run stored the seat (`demo-user-superadmin`) under a different e-mail
 * address. Before the fix, the upsert keyed on the new address found no row, re-inserted the
 * same id and failed with P2002 (User_pkey), so `pnpm db:seed` exited 1 on every such database.
 *
 * The test seeds once, puts the seat back on the legacy address, then runs the seed twice more
 * through the same entry point as `pnpm db:seed` (a child process, so the `require.main` path
 * runs for real). Every run must exit 0, and the seat must end on the current address.
 *
 * It writes to "User", so it only runs when DATABASE_URL names a local throwaway database
 * (`fabrika_test[_ng<n>]`, the same rule as the other live suites). Locally it skips with a
 * warning when that is not met; in CI it fails.
 */
const SUITE = 'seed demo admin rerun test';
const SEAT_ID = 'demo-user-superadmin';
const LEGACY_EMAIL = 'legacy-admin@example.org';
const CURRENT_EMAIL = 'admin@example.com';

const url = process.env.DATABASE_URL;
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const RUNNABLE = url !== undefined && isLocalDbUrl(url) && isThrowawayDbName(dbName);
if (!RUNNABLE) {
  skipOrFailInCi(SUITE, `DATABASE_URL must be a local throwaway database (got "${dbName || 'unset'}")`);
}

const execFileAsync = promisify(execFile);

async function runSeed(): Promise<{ code: number; stderr: string }> {
  try {
    await execFileAsync('pnpm', ['exec', 'tsx', 'prisma/seed-tenant-workspace.ts'], {
      cwd: process.cwd(),
      env: process.env,
      timeout: 180_000,
    });
    return { code: 0, stderr: '' };
  } catch (e) {
    const err = e as { code?: number; stderr?: string };
    return { code: typeof err.code === 'number' ? err.code : 1, stderr: err.stderr ?? String(e) };
  }
}

describe.skipIf(!RUNNABLE)('demo admin seat re-seeds over an older address', () => {
  let client: pg.Client;

  beforeAll(async () => {
    client = new pg.Client({ connectionString: url });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end();
  });

  test('seeding again with the seat on the legacy address exits 0 every time and ends on the current address', async () => {
    const first = await runSeed();
    expect(first.code, first.stderr).toBe(0);

    await client.query('UPDATE "User" SET email = $1 WHERE id = $2', [LEGACY_EMAIL, SEAT_ID]);

    const second = await runSeed();
    expect(second.code, second.stderr).toBe(0);
    const third = await runSeed();
    expect(third.code, third.stderr).toBe(0);

    const { rows } = await client.query<{ email: string }>('SELECT email FROM "User" WHERE id = $1', [SEAT_ID]);
    expect(rows).toEqual([{ email: CURRENT_EMAIL }]);
  }, 300_000);
});
