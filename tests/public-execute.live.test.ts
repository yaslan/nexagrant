import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { publicExecutableFunctions } from '../scripts/public-execute';
import { withDdlRestoreGuard } from './helpers/ddl-restore-guard';
import { envValue } from './helpers/dotenv';
import { isLocalDbUrl, skipOrFailInCi } from './helpers/live-db-role';
import { holdTestDbLocks, INTAKE_DDL_LOCKS, PUBLIC_LEAD_TABLE_LOCK } from './helpers/test-db-lock';

/** NG-607: the budget for waiting on the intake locks (the cookie and expert-prereg files hold them for their whole run). */
const LOCK_WAIT_MS = 240_000;

/**
 * NG-571 — PUBLIC may EXECUTE none of our functions, on a database without `anon`/`authenticated` too.
 *
 * The catalogue tests run in one transaction that rolls back. Only the last test commits a function:
 * rls:verify measures on its own connection and would not see it otherwise. It holds
 * PUBLIC_LEAD_TABLE_LOCK, the lock rls-verify-app-role.live (which expects exit 0) also takes, and a
 * watchdog drops the function if this process dies. The function returns a constant.
 */
const SUITE = 'PUBLIC EXECUTE live test (NG-571)';
const REPO = resolve(import.meta.dirname, '..');
const OWNER_URL = envValue('DATABASE_URL');
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const FN = `ng571_probe_${randomBytes(4).toString('hex')}`;

const admin = new pg.Client({ connectionString: OWNER_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const REACHABLE = Boolean(OWNER_URL && RLS_URL) && (await admin.connect().then(() => true).catch(() => false));
if (!REACHABLE) skipOrFailInCi(SUITE, 'DATABASE_URL / DATABASE_URL_RLS_TEST is not set or Postgres is unreachable');
const HAS_DB = REACHABLE && isLocalDbUrl(OWNER_URL!);
if (REACHABLE && !HAS_DB) skipOrFailInCi(SUITE, 'DATABASE_URL is not a local database; this suite runs DDL');

/** The NG-571 block of prisma/rls.sql, verbatim. */
function ng571Block(): string {
  const sql = readFileSync(join(REPO, 'prisma/rls.sql'), 'utf8');
  const start = sql.indexOf('-- NG-571: PUBLIC holds EXECUTE');
  const doAt = sql.indexOf('DO $$', start);
  const end = sql.indexOf('END $$;', doAt);
  if (start < 0 || doAt < 0 || end < 0) throw new Error('prisma/rls.sql: NG-571 block not found');
  return sql.slice(doAt, end + 'END $$;'.length);
}

async function rolledBack(fn: () => Promise<void>): Promise<void> {
  await admin.query('begin');
  try {
    await fn();
  } finally {
    await admin.query('rollback');
  }
}

const probes = async () => (await publicExecutableFunctions(admin)).filter((f) => f.fn.includes(FN));

describe.skipIf(!HAS_DB)('NG-571: PUBLIC EXECUTE on our functions', () => {
  // NG-607: the intake locks are held for the whole file, taken before the first test. Their wait
  // has its own hook budget (LOCK_WAIT_MS), so it no longer eats into the 180 s rls:verify test.
  // NG-614: the request is kept, not only awaited. If beforeAll times out, the request stays queued
  // in Postgres; afterAll waits for it and releases it, so no lock is left queued after the file.
  let intakeLocks: Promise<(() => Promise<void>) | undefined> | undefined;
  beforeAll(async () => {
    intakeLocks = holdTestDbLocks(OWNER_URL!, INTAKE_DDL_LOCKS);
    await intakeLocks;
  }, LOCK_WAIT_MS);
  afterAll(async () => {
    try {
      const releaseIntakeLocks = await intakeLocks;
      await releaseIntakeLocks?.();
    } finally {
      await admin.end();
    }
  });

  it('reports a function that forgot its REVOKE, for any owner and both schemas; the rls.sql block closes it', async () => {
    await rolledBack(async () => {
      await admin.query(`create function public.${FN}() returns int language sql security definer set search_path = pg_catalog as 'select 1'`);
      await admin.query(`create function fabrika_private.${FN}() returns int language sql as 'select 1'`);
      await admin.query(`create function public.${FN}_sys() returns int language sql as 'select 1'`);
      await admin.query(`alter function public.${FN}_sys() owner to fabrika_system`);
      await admin.query(`create function public.${FN}_trg() returns trigger language plpgsql as 'begin return new; end'`);
      await admin.query(`create function public.${FN}_dtrg() returns trigger language plpgsql security definer set search_path = pg_catalog as 'begin return new; end'`);
      // Not ${FN}_trg(): an INVOKER trigger function cannot be called and gives its caller nothing.
      expect(Object.fromEntries((await probes()).map((f) => [f.fn, f.definer]))).toEqual({
        [`${FN}()`]: true,
        [`${FN}_sys()`]: false,
        [`${FN}_dtrg()`]: true,
        [`fabrika_private.${FN}()`]: false,
      });

      await admin.query(ng571Block());
      expect(await probes()).toEqual([]);
      const { rows } = await admin.query<{ app: boolean }>(`select has_function_privilege('fabrika_app', 'public.${FN}()', 'EXECUTE') as app`);
      expect(rows[0]?.app, 'the block grants nothing: no explicit GRANT, no access').toBe(false);
    });
  });

  it('the block leaves pgvector callable by fabrika_app and keeps explicit grants', async () => {
    await rolledBack(async () => {
      await admin.query(ng571Block());
      await admin.query('set local role fabrika_app');
      const { rows } = await admin.query<{ d: number; sealed: boolean }>(
        `select '[1,2]'::vector <=> '[1,2]'::vector as d, public.system_scope_sealed() as sealed`
      );
      expect(rows[0]).toEqual({ d: 0, sealed: false });
    });
  });

  it('rls:verify --require-db exits 1 and names the function', async () => {
    const drop = `drop function if exists public.${FN}()`;
    // NG-607: the INTAKE_DDL_LOCKS are held from beforeAll (below), not taken here. Taken inside
    // this `it`, their wait counted against the 180 s test budget (B-1, PR #661): a long queue behind
    // cookie-consent-record / expert-prereg-app-role then failed the test before rls:verify ran.
    await withDdlRestoreGuard(
      OWNER_URL!,
      drop,
      async () => {
        try {
          await admin.query(`create function public.${FN}() returns int language sql security definer set search_path = pg_catalog as 'select 1'`);
          const run = spawnSync(join(REPO, 'node_modules/.bin/tsx'), ['scripts/check-rls-live.ts', '--require-db'], {
            cwd: REPO,
            env: { ...process.env, DATABASE_URL: OWNER_URL, DATABASE_URL_RLS_TEST: RLS_URL },
            encoding: 'utf8',
            timeout: 170_000,
          });
          const out = `${run.stdout}${run.stderr}`;
          expect(run.status, out.slice(-2000)).toBe(1);
          expect(out).toContain(`${FN}() (SECURITY DEFINER, sahip `);
        } finally {
          await admin.query(drop);
        }
      },
      [PUBLIC_LEAD_TABLE_LOCK]
    );
  }, 180_000);
});
