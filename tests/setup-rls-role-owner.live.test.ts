import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withRoleDdlLock } from '../scripts/role-ddl-lock';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-581 — `pnpm db:rls-role` run by a schema owner that is NOT a superuser.
 *
 * The live owner (`fabrika_owner`) is NOSUPERUSER + BYPASSRLS + CREATEROLE. Postgres refuses any
 * `ALTER ROLE … NOSUPERUSER` from such a role, even when the role already is NOSUPERUSER: "permission
 * denied to alter role". CI runs db:rls-role as the superuser, so only the second run on a live-shaped
 * owner exposes it. This suite creates that owner (a superuser is needed for CREATE ROLE, as in CI),
 * gives it its own fresh database, and runs the real script twice as that owner, then twice as the
 * superuser on the same database.
 *
 * Two grant shapes for the owner on the shared roles are run:
 *   canonical  ADMIN on both roles (what a creator gets for the roles it creates).
 *   live       the rows measured on the live cluster (19.12.2026, read only): ADMIN on fabrika_app; on
 *              fabrika_system NOT admin, but INHERIT and SET. Here the script must NOT try to GRANT
 *              fabrika_system again (step 4 of rls-system-role.sql sees SET and skips it).
 *
 * The app and system roles are cluster-wide and shared with every other suite, so they are never
 * created or dropped here: the script runs in keep mode against them (passwords from .env). Only the
 * temporary owner role and the database this file creates are dropped.
 *
 * Role DDL (CREATE/GRANT/DROP ROLE) runs inside withRoleDdlLock (NG-574/NG-575). The script itself takes
 * that lock, so it is never called while this file holds it.
 */

const SUITE = 'db:rls-role non-superuser owner live test';
const REPO = resolve(import.meta.dirname, '..');
const SCRIPT = join(REPO, 'scripts/setup-rls-role.ts');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const ADMIN_URL = envValue('DATABASE_URL');
const APP_URL = envValue('DATABASE_URL_RLS_TEST') ?? '';
const SYSTEM_URL = envValue('DATABASE_URL_SYSTEM') ?? '';

const APP_ROLE = 'fabrika_app';
const SYSTEM_ROLE = 'fabrika_system';

type Membership = { role: string; admin: boolean; inherit: boolean; set: boolean };
type Shape = {
  name: string;
  /** GRANT options the owner gets on each shared role, as set by the superuser fixture. */
  grants: Array<{ role: string; options: string }>;
  /** The membership rows the fixture must produce; checked before any script run. */
  expected: Membership[];
};

const SHAPES: Shape[] = [
  {
    name: 'canonical owner (ADMIN on both roles)',
    grants: [
      { role: APP_ROLE, options: 'ADMIN TRUE, INHERIT FALSE, SET FALSE' },
      { role: SYSTEM_ROLE, options: 'ADMIN TRUE, INHERIT FALSE, SET FALSE' },
    ],
    expected: [
      { role: APP_ROLE, admin: true, inherit: false, set: false },
      { role: SYSTEM_ROLE, admin: true, inherit: false, set: false },
    ],
  },
  {
    // Rows read from the live cluster (leed-gnd, 19.12.2026 21:4x, read only):
    //   fabrika_app    fabrika_owner  fabrika  t  f  f
    //   fabrika_system fabrika_owner  fabrika  f  t  t
    name: 'live owner (measured 19.12.2026: ADMIN on fabrika_app, INHERIT+SET on fabrika_system)',
    grants: [
      { role: APP_ROLE, options: 'ADMIN TRUE, INHERIT FALSE, SET FALSE' },
      { role: SYSTEM_ROLE, options: 'ADMIN FALSE, INHERIT TRUE, SET TRUE' },
    ],
    expected: [
      { role: APP_ROLE, admin: true, inherit: false, set: false },
      { role: SYSTEM_ROLE, admin: false, inherit: true, set: true },
    ],
  },
];

// Reachability probe only. Each suite opens its own admin connection (a shared one would be closed by the first suite's afterAll).
const probe = ADMIN_URL ? new pg.Client({ connectionString: serverUrl('postgres', ADMIN_URL) }) : undefined;
let reachable = false;
if (probe) {
  await probe.connect().then(
    () => (reachable = true),
    () => undefined
  );
  await probe.end().catch(() => undefined);
}
const missing = !reachable
  ? ADMIN_URL
    ? 'database unavailable'
    : 'DATABASE_URL is not set'
  : !APP_URL
    ? 'DATABASE_URL_RLS_TEST is not set'
    : !SYSTEM_URL
      ? 'DATABASE_URL_SYSTEM is not set'
      : undefined;
if (missing) {
  skipOrFailInCi(SUITE, missing);
}
const ready = reachable && APP_URL !== '' && SYSTEM_URL !== '';

function serverUrl(database: string, source: string): string {
  const url = new URL(source);
  url.pathname = `/${database}`;
  return url.toString();
}

/** Runs the real script from a scratch directory with an explicit environment. */
function runScript(cwd: string, env: Record<string, string>) {
  // All three URLs are passed explicitly, so nothing inherited from this shell can point the run elsewhere.
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  const run = spawnSync(TSX, [SCRIPT], { cwd, env: childEnv, encoding: 'utf8', timeout: 120_000 });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ng581-rls-role-'));
  symlinkSync(join(REPO, 'prisma'), join(dir, 'prisma'));
  return dir;
}

for (const shape of SHAPES) {
  describe.skipIf(!ready)(`${SUITE} · ${shape.name}`, () => {
    // Hex only: it goes into a quoted CREATE ROLE literal, so no character needs escaping.
    const RUN = `${Date.now()}_${randomUUID().slice(0, 8)}`.replace(/-/g, '');
    const OWNER = `fo581own_${RUN}`;
    const DB = `fo581db_${RUN}`;
    const OWNER_PW = randomBytes(18).toString('hex');

    const ownerUrl = (): string => {
      const url = new URL(serverUrl(DB, ADMIN_URL as string));
      url.username = OWNER;
      url.password = OWNER_PW;
      return url.toString();
    };
    const superUrl = (): string => serverUrl(DB, ADMIN_URL as string);

    let admin: pg.Client;
    let scratch = '';
    let fixtureMemberships: Membership[] = [];
    let ownerRun1: { status: number | null; output: string } | undefined;
    let ownerRun2: { status: number | null; output: string } | undefined;
    let superRun1: { status: number | null; output: string } | undefined;
    let superRun2: { status: number | null; output: string } | undefined;

    beforeAll(async () => {
      admin = new pg.Client({ connectionString: serverUrl('postgres', ADMIN_URL as string) });
      await admin.connect();
      // The temporary owner is created the way the live one is: LOGIN, BYPASSRLS, CREATEROLE, NOSUPERUSER.
      const { rows } = await admin!.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
      if (!rows[0]?.rolsuper) {
        throw new Error(`${SUITE}: DATABASE_URL must be a superuser to CREATE ROLE ${OWNER}; it is not.`);
      }
      // Role DDL under the cluster-wide role lock. The lock is released before the script runs (it takes it too).
      await withRoleDdlLock(ADMIN_URL!, async () => {
        await admin!.query(
          `CREATE ROLE "${OWNER}" LOGIN NOSUPERUSER BYPASSRLS CREATEROLE NOCREATEDB PASSWORD '${OWNER_PW}'`
        );
        for (const { role, options } of shape.grants) {
          await admin!.query(`GRANT "${role}" TO "${OWNER}" WITH ${options}`);
        }
      });
      await admin!.query(`CREATE DATABASE "${DB}" OWNER "${OWNER}"`);

      // Read the fixture back: the tests below check it matches the shape, before any script run.
      const { rows: memberRows } = await admin!.query(
        `SELECT g.rolname AS role, am.admin_option AS admin, am.inherit_option AS inherit, am.set_option AS set
           FROM pg_auth_members am
           JOIN pg_roles g ON g.oid = am.roleid
           JOIN pg_roles m ON m.oid = am.member
          WHERE m.rolname = $1 AND g.rolname = ANY($2)
          ORDER BY g.rolname`,
        [OWNER, [APP_ROLE, SYSTEM_ROLE]]
      );
      fixtureMemberships = memberRows as Membership[];

      // The owner creates the one table the login proof reads, as the live owner owns its tables.
      const owner = new pg.Client({ connectionString: ownerUrl() });
      await owner.connect();
      try {
        await owner.query('CREATE TABLE "Tenant" (id text PRIMARY KEY)');
      } finally {
        await owner.end();
      }

      scratch = scratchDir();
      const env = { DATABASE_URL: ownerUrl(), DATABASE_URL_RLS_TEST: APP_URL, DATABASE_URL_SYSTEM: SYSTEM_URL };
      ownerRun1 = runScript(scratch, env);
      ownerRun2 = runScript(scratch, env);
      // The superuser runs on the same database (its grants and the proof run there too).
      const superEnv = { DATABASE_URL: superUrl(), DATABASE_URL_RLS_TEST: APP_URL, DATABASE_URL_SYSTEM: SYSTEM_URL };
      superRun1 = runScript(scratch, superEnv);
      superRun2 = runScript(scratch, superEnv);
    }, 300_000);

    afterAll(async () => {
      // Nothing here is swallowed: each step's error is reported with console.warn, kept, and thrown at the end.
      let cleanupError: unknown;
      try {
        await admin!.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
      } catch (error) {
        console.warn(`${SUITE}: DROP DATABASE "${DB}" failed:`, error);
        cleanupError ??= error;
      }
      try {
        // DROP OWNED BY first: it removes the membership rows the owner granted (the superuser's own
        // grants stay); DROP ROLE then fails while any of them is left (PG16, measured NG-581).
        await withRoleDdlLock(ADMIN_URL!, async () => {
          await admin!.query(`DROP OWNED BY "${OWNER}"`);
          await admin!.query(`DROP ROLE "${OWNER}"`);
        });
      } catch (error) {
        console.warn(`${SUITE}: DROP ROLE "${OWNER}" failed:`, error);
        cleanupError ??= error;
      }
      try {
        const { rows } = await admin!.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [OWNER]);
        if (rows.length > 0) {
          console.warn(`${SUITE}: temporary owner "${OWNER}" is still in pg_roles after cleanup`);
          cleanupError ??= new Error(`${SUITE}: temporary owner "${OWNER}" is still in pg_roles after cleanup`);
        }
      } catch (error) {
        cleanupError ??= error;
      }
      await admin!.end().catch(() => undefined);
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      if (cleanupError) throw cleanupError;
    }, 120_000);

    it(`the fixture has the ${shape.name} membership rows`, () => {
      expect(fixtureMemberships).toEqual(shape.expected);
    });

    it('a non-superuser owner runs db:rls-role and exits 0 (first run)', () => {
      expect(ownerRun1?.status, ownerRun1?.output).toBe(0);
    }, 120_000);

    it('the same owner runs db:rls-role a second time and exits 0 without ALTER ROLE permission denied', () => {
      expect(ownerRun2?.output).not.toContain('permission denied to alter role');
      expect(ownerRun2?.status, ownerRun2?.output).toBe(0);
      expect(ownerRun2?.output).toContain('Password left unchanged');
    }, 120_000);

    it('the superuser runs db:rls-role on the same database and exits 0 (first run)', () => {
      expect(superRun1?.status, superRun1?.output).toBe(0);
    }, 120_000);

    it('the superuser runs db:rls-role a second time and exits 0 (second run)', () => {
      expect(superRun2?.output).not.toContain('permission denied');
      expect(superRun2?.status, superRun2?.output).toBe(0);
    }, 120_000);
  });
}
