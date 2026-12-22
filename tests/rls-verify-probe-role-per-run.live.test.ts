import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withRoleDdlLock } from '../scripts/role-ddl-lock';
import { claimProbeRole, sweepOrphanProbeRoles } from '../scripts/probe-role-sweep';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';
import { probeRoleNamesIn, roleExists } from './helpers/probe-role';
import { holdTestDbLocks, INTAKE_DDL_LOCKS } from './helpers/test-db-lock';

/**
 * NG-547 (NG-528 D-3): every `rls:verify` run measures through a throwaway probe role. That role used
 * to have one cluster-wide name, `rls_verify_probe`, and a run dropped that name before creating its
 * own. A second run on the same cluster (a second gate, or two files) could therefore drop the role
 * the first run was measuring with.
 *
 * Deterministic setup: this file creates a stand-in role under the old fixed name and keeps a session
 * logged in as it, the way a run in progress does. A run must neither drop that role nor break that
 * session. Two runs in parallel must both pass and leave no probe role behind.
 */
const SUITE = 'rls:verify probe role per run';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const ADMIN_URL = envValue('DATABASE_URL');
const STAND_IN = 'rls_verify_probe';

type Run = { code: number | null; out: string };

function runCheck(): Promise<Run> {
  return new Promise((resolveRun) => {
    const child = spawn(TSX, ['scripts/check-rls-live.ts', '--require-db'], {
      cwd: REPO,
      // Empty DATABASE_URL_RLS_TEST: the run has to create its own probe role, which is the path under test.
      env: { ...process.env, DATABASE_URL: ADMIN_URL, DATABASE_URL_RLS_TEST: '' },
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    child.on('close', (code) => resolveRun({ code, out }));
  });
}

const admin = new pg.Client({ connectionString: ADMIN_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const HAS_DB = Boolean(ADMIN_URL) && (await admin.connect().then(() => true).catch(() => false));
if (!HAS_DB) skipOrFailInCi(SUITE, 'DATABASE_URL is not set, or Postgres is unreachable');

describe.skipIf(!HAS_DB)(`NG-547: ${SUITE}`, () => {
  const password = randomBytes(24).toString('base64url');
  let standIn: pg.Client | undefined;
  let created = false;
  let releaseLocks: (() => Promise<void>) | undefined;
  let releaseStandInOwner: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    // NG-575: the run measures the policies on the tables the intake DDL rewrites (and the policy-set
    // file rewrites them under these same locks). Held for the whole file, in INTAKE_DDL_LOCKS order.
    releaseLocks = await holdTestDbLocks(ADMIN_URL!, INTAKE_DDL_LOCKS);
    // NG-597: a leftover of a killed run under the old fixed name is dropped here (no live session, no live
    // owner). A role that is in use is kept, and the refusal below still stops this file from touching it.
    await sweepOrphanProbeRoles(ADMIN_URL!);
    const { rows } = await admin.query<{ n: number }>(`select count(*)::int as n from pg_roles where rolname = $1`, [STAND_IN]);
    if (rows[0]!.n > 0) throw new Error(`${STAND_IN} already exists on this cluster; refusing to touch a role this file did not create.`);
    // NG-597: this file owns the stand-in from before its CREATE until afterAll drops it, so no sweep can take it in between.
    releaseStandInOwner = await claimProbeRole(ADMIN_URL!, STAND_IN);
    // NG-575: CREATE ROLE and GRANT write the cluster-wide catalog. Unlocked, they raced setup-rls-role.ts
    // in another file ("tuple concurrently updated", gate red on rls-verify-snapshot-race), so take the same lock.
    await withRoleDdlLock(ADMIN_URL!, async () => {
      await admin.query('SELECT set_config($1, $2, false)', ['fabrika.standin_password', password]);
      await admin.query(`DO $$
        DECLARE pw text := current_setting('fabrika.standin_password', true);
        BEGIN
          EXECUTE format('CREATE ROLE ${STAND_IN} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD %L', pw);
          EXECUTE format('GRANT CONNECT ON DATABASE %I TO ${STAND_IN}', current_database());
        END $$;`);
    });
    created = true;
    const url = new URL(ADMIN_URL!);
    url.username = STAND_IN;
    url.password = password;
    standIn = new pg.Client({ connectionString: url.toString() });
    await standIn.connect();
  }, 300_000);

  afterAll(async () => {
    await standIn?.end().catch(() => {});
    if (created) {
      // NG-575: DROP OWNED / DROP ROLE write the cluster-wide catalog too; same lock as the CREATE.
      await withRoleDdlLock(ADMIN_URL!, () =>
        admin.query(`DO $$
          BEGIN
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${STAND_IN}') THEN
              EXECUTE 'DROP OWNED BY ${STAND_IN}';
              EXECUTE 'DROP ROLE ${STAND_IN}';
            END IF;
          END $$;`)
      ).catch(() => {});
    }
    await admin.end().catch(() => {});
    await releaseStandInOwner?.();
    await releaseLocks?.();
  }, 300_000);

  it('a run leaves a probe role in use by another session alone and still passes', async () => {
    const run = await runCheck();
    const alive = await standIn!.query('select 1 as ok').then(() => true, () => false);
    const { rows } = await admin.query<{ n: number }>(`select count(*)::int as n from pg_roles where rolname = $1`, [STAND_IN]);
    expect(run.code, run.out.slice(-3000)).toBe(0);
    expect(rows[0]!.n, `${STAND_IN} was dropped by another run`).toBe(1);
    expect(alive, 'the session logged in as the stand-in probe role was broken by the run').toBe(true);
  }, 600_000);

  it('two runs in parallel both pass and leave no per-run probe role behind', async () => {
    const [a, b] = await Promise.all([runCheck(), runCheck()]);
    expect(a.code, a.out.slice(-3000)).toBe(0);
    expect(b.code, b.out.slice(-3000)).toBe(0);
    // NG-575 (review C1): count only the names these two runs printed. A global `rls_verify_probe_%`
    // count also sees other files' runs and a crashed run's leftover, which this test does not own.
    const own = [...new Set([...probeRoleNamesIn(a.out), ...probeRoleNamesIn(b.out)])];
    expect(own, 'the runs did not report their probe roles').toHaveLength(2);
    for (const name of own) {
      expect(await roleExists(admin, name), `per-run probe role ${name} left behind`).toBe(false);
    }
  }, 900_000);
});
