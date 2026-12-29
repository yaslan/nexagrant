import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { withRoleDdlLock } from '../scripts/role-ddl-lock';
import { claimProbeRole } from '../scripts/probe-role-sweep';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';
import { roleExists } from './helpers/probe-role';
import { INTAKE_DDL_LOCKS, INTAKE_LOCK_WAIT_MS, withTestDbLocks } from './helpers/test-db-lock';

/**
 * NG-646 Ö-1 / Ö-A (NG-638 K-review): `rls:verify` exempts a run probe role from the regional public view's
 * ACL check only when it is a plain role holding SELECT. A probe role that is SUPERUSER, BYPASSRLS, holds
 * GRANT OPTION, or is a member of another role must turn the check red. A plain SELECT-only probe role stays green.
 *
 * Each case creates a stand-in probe role under the run's own name shape (rls_verify_probe_<pid>_<hex>), runs
 * scripts/check-rls-live.ts against this cluster, and drops the role. The membership case grants no ACL entry on
 * the view at all: the ACL check cannot see it, so only the attribute scan catches it.
 */
const SUITE = 'rls:verify regional view privilege';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const ADMIN_URL = envValue('DATABASE_URL');
const VIEW = 'PublishedRegionalProgram';

type Run = { code: number | null; out: string };

function runCheck(): Promise<Run> {
  return new Promise((resolveRun) => {
    const child = spawn(TSX, ['scripts/check-rls-live.ts', '--require-db'], {
      cwd: REPO,
      // Empty DATABASE_URL_RLS_TEST: the run creates its own probe role, which is the path under test.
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

type Case = {
  name: string;
  /** Role attributes, e.g. SUPERUSER or NOSUPERUSER BYPASSRLS. */
  attrs: string;
  /** Statements that give the stand-in its privilege; `ROLE` is replaced by the stand-in's name. */
  grants: string[];
  /** true: the check must turn red and name the role. false: the check must stay green. */
  red: boolean;
};

const CASES: Case[] = [
  {
    name: 'a plain probe role with SELECT only stays green',
    attrs: 'NOSUPERUSER NOBYPASSRLS',
    grants: [`GRANT SELECT ON "${VIEW}" TO ROLE`],
    red: false,
  },
  {
    name: 'a SUPERUSER probe role with SELECT turns the check red',
    attrs: 'SUPERUSER NOBYPASSRLS',
    grants: [`GRANT SELECT ON "${VIEW}" TO ROLE`],
    red: true,
  },
  {
    name: 'a BYPASSRLS probe role with SELECT turns the check red',
    attrs: 'NOSUPERUSER BYPASSRLS',
    grants: [`GRANT SELECT ON "${VIEW}" TO ROLE`],
    red: true,
  },
  {
    name: 'a probe role with SELECT and GRANT OPTION turns the check red',
    attrs: 'NOSUPERUSER NOBYPASSRLS',
    grants: [`GRANT SELECT ON "${VIEW}" TO ROLE WITH GRANT OPTION`],
    red: true,
  },
  {
    name: 'a probe role that is a member of pg_read_all_data (no ACL entry on the view) turns the check red',
    attrs: 'NOSUPERUSER NOBYPASSRLS',
    grants: ['GRANT pg_read_all_data TO ROLE'],
    red: true,
  },
];

describe.skipIf(!HAS_DB)(`NG-646 Ö-1/Ö-A: ${SUITE}`, () => {
  afterAll(async () => {
    await admin.end().catch(() => {});
  });

  for (const c of CASES) {
    // NG-646 R-1: the privileged probe role exists only inside this test's window, and the window is held
    // under the intake locks (the check-rls-live files take the same ones around their runs). The role is dropped
    // inside the window, before the locks are released, also when the test fails.
    it(c.name, () => withTestDbLocks(ADMIN_URL!, INTAKE_DDL_LOCKS, async () => {
      // Same name shape as a run's own probe role, so the check treats it as one (isRunProbeRole).
      const role = `rls_verify_probe_${process.pid}_${randomBytes(4).toString('hex')}`;
      const releaseOwner = await claimProbeRole(ADMIN_URL!, role);
      let created = false;
      try {
        await withRoleDdlLock(ADMIN_URL!, async () => {
          await admin.query(`CREATE ROLE "${role}" LOGIN ${c.attrs} PASSWORD '${randomBytes(12).toString('hex')}'`);
          created = true;
          await admin.query(`GRANT CONNECT ON DATABASE "${(await admin.query<{ d: string }>('select current_database() as d')).rows[0]!.d}" TO "${role}"`);
          for (const g of c.grants) await admin.query(g.replace(/\bROLE\b/, `"${role}"`));
        });
        const run = await runCheck();
        if (c.red) {
          expect(run.code, run.out.slice(-3000)).not.toBe(0);
          expect(run.out, `the check did not name ${role}`).toContain(role);
        } else {
          expect(run.code, run.out.slice(-3000)).toBe(0);
          expect(run.out, `the ordinary probe role ${role} was reported`).not.toContain(`beklenmeyen yetki sahibi: ${role}`);
        }
      } finally {
        if (created) {
          await withRoleDdlLock(ADMIN_URL!, () =>
            admin.query(`DO $$
              BEGIN
                IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
                  EXECUTE 'DROP OWNED BY ${role}';
                  EXECUTE 'DROP ROLE ${role}';
                END IF;
              END $$;`)
          ).catch(() => {});
        }
        await releaseOwner();
        expect(await roleExists(admin, role), `${role} left behind`).toBe(false);
      }
    }), 600_000 + INTAKE_LOCK_WAIT_MS);
  }
});
