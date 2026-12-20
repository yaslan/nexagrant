import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';
import { INTAKE_DDL_LOCKS, withTestDbLocks } from './helpers/test-db-lock';

/**
 * NG-528: `ops.sh verify` runs check-rls-live with DATABASE_URL = fabrika_app. The populated tables
 * were counted over that connection, which reads 0 rows outside a tenant context, so the read probe
 * was skipped and the run still ended green, claiming reads were refused. The counts must come from
 * the BYPASSRLS connection (OWNER_DATABASE_URL). Read-only here: rls:verify rolls back every probe.
 */
const SUITE = 'rls:verify with the app role as DATABASE_URL';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const OWNER_URL = envValue('DATABASE_URL');
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');

const owner = new pg.Client({ connectionString: OWNER_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const HAS_DB = Boolean(OWNER_URL && RLS_URL) && (await owner.connect().then(() => true).catch(() => false));
if (!HAS_DB) skipOrFailInCi(SUITE, 'DATABASE_URL / DATABASE_URL_RLS_TEST is not set, or Postgres is unreachable');

/**
 * Under the locks of the tests that commit a mutated policy, so their mutation is not what we measure.
 * NG-575: all of INTAKE_DDL_LOCKS (not only PUBLIC and EXPERT): the run reads CookieConsentRecord and
 * ExpertPreRegAttempt too, and an unlocked read of those tables deadlocked with the intake restore.
 */
function rlsVerifyAsAppRole(ownerUrl: string): Promise<{ status: number | null; out: string }> {
  return withTestDbLocks(OWNER_URL!, INTAKE_DDL_LOCKS, async () => {
    const run = spawnSync(TSX, ['scripts/check-rls-live.ts', '--require-db'], {
      cwd: REPO,
      // '' rather than unset: the script would otherwise fall back to the .env file.
      env: { ...process.env, DATABASE_URL: RLS_URL, DATABASE_URL_RLS_TEST: RLS_URL, OWNER_DATABASE_URL: ownerUrl },
      encoding: 'utf8',
      timeout: 170_000,
    });
    return { status: run.status, out: `${run.stdout}${run.stderr}` };
  });
}

describe.skipIf(!HAS_DB)('NG-528: ' + SUITE, () => {
  afterAll(async () => {
    await owner.end();
  });

  it('runs the read probe on the populated tables, counted over OWNER_DATABASE_URL', async () => {
    const { rows } = await owner.query<{ n: number }>('select count(*)::int as n from "Membership"');
    expect(rows[0]!.n, 'precondition: seeded tenant rows (pnpm db:seed)').toBeGreaterThan(0);

    const { status, out } = await rlsVerifyAsAppRole(OWNER_URL!);

    expect(out).toContain('kaynak: DATABASE_URL');
    expect(out).toMatch(/okuma \(negatif\): app\.tenant_id yokken [1-9]\d* dolu tablonun hepsi 0 satır döndü/);
    expect(out).toMatch(/okuma \(pozitif\): \w+ kendi kiracısı bağlamında [1-9]\d* satır döndü/);
    expect(out).not.toContain('okuma sondası koşulmadı');
    expect(status, out.slice(-2000)).toBe(0);
  }, 180_000);

  it('exits 1 without a BYPASSRLS connection: the expected row counts cannot be taken', async () => {
    const { status, out } = await rlsVerifyAsAppRole('');

    expect(status, out.slice(-2000)).toBe(1);
    expect(out).toContain('yeşil YAZILMIYOR');
    expect(out).not.toContain('✅');
  }, 180_000);
});
