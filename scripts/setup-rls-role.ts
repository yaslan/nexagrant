/**
 * Creates the two RLS-subject database roles on the local database, then proves
 * each one is not exempt from row level security:
 *
 *   fabrika_app     the app connection (DATABASE_URL_RLS_TEST). Subject to RLS; may not seal
 *                   a system scope (ADR-0013).
 *   fabrika_system  the system-scope connection (DATABASE_URL_SYSTEM). Inherits fabrika_app's
 *                   grants and alone may call enter_system_scope (ADR-0013, K-591685 = A).
 *
 *   pnpm db:rls-role              # create if missing; otherwise re-apply grants here
 *   pnpm db:rls-role:rollback     # remove both roles again (system first, it depends on app)
 *
 * Roles are cluster-wide but DATABASE_URL_* lives in one checkout's .env. Re-setting
 * a password from here would silently break every other checkout that shares the
 * database, so an existing role's password is never altered: it must already match
 * this .env, or the script fails. Rotating means rollback + create (see the error
 * message for the exact steps).
 *
 * Grants are per database, the role is per cluster. An existing role therefore
 * still gets the grant half of its SQL applied to THIS database, and the login proof
 * runs against THIS database, not the one the .env URL happens to name.
 *
 * Passwords are never written into a .sql file. They come from the role's
 * DATABASE_URL_* variable in .env; if that is absent, a random password is generated
 * and the connection string is appended to .env once.
 *
 * This script deliberately does NOT touch DATABASE_URL. See prisma/rls-app-role.sql
 * for why the connections stay separate.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';

type RoleSpec = {
  role: string;
  envKey: string;
  /** GUC the password travels in (set_config), so it never appears in the SQL text. */
  pwGuc: string;
  sqlFile: string;
  rollbackFile: string;
  comment: string;
};

/** Order matters: fabrika_system inherits fabrika_app's grants, so app is created first and dropped last. */
const APP: RoleSpec = {
  role: 'fabrika_app',
  envKey: 'DATABASE_URL_RLS_TEST',
  pwGuc: 'fabrika.app_password',
  sqlFile: 'prisma/rls-app-role.sql',
  rollbackFile: 'prisma/rls-app-role-rollback.sql',
  comment: '# RLS-subject role (NOBYPASSRLS) used by tests/rls.spec.ts. Not the app connection.',
};

const SYSTEM: RoleSpec = {
  role: 'fabrika_system',
  envKey: 'DATABASE_URL_SYSTEM',
  pwGuc: 'fabrika.system_password',
  sqlFile: 'prisma/rls-system-role.sql',
  rollbackFile: 'prisma/rls-system-role-rollback.sql',
  comment: '# System-scope role (ADR-0013): the second pool used by withSystemScope. Not the app connection.',
};

const ENV_PATH = resolve(process.cwd(), '.env');
const rollback = process.argv.includes('--rollback');

/** Minimal .env reader: we only need a few keys and must not clobber process.env. */
function readDotenv(): Record<string, string> {
  if (!existsSync(ENV_PATH)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(ENV_PATH, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1).replace(/^["']|["']$/g, '');
  }
  return out;
}

/** Strips psql meta-commands (`\set …`), which the wire protocol cannot run. */
function loadSql(file: string): string {
  return readFileSync(resolve(process.cwd(), file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');
}

/** Hosts this script may touch; parsed hostname, not a substring (see scripts/apply-rls.ts). */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', 'postgres']);

/** Unparseable URL → '' (fails the guard closed). */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function redact(url: string): string {
  return url.replace(/:\/\/([^:/@]+):([^@]*)@/, (_m, user) => `://${user}:***@`);
}

async function main() {
  const dotenv = readDotenv();
  const adminUrl = process.env.DATABASE_URL ?? dotenv.DATABASE_URL;
  if (!adminUrl) throw new Error('DATABASE_URL is not set; cannot reach the local database.');

  if (!LOCAL_HOSTS.has(hostOf(adminUrl))) {
    throw new Error(`Refusing to run against a non-local database: ${redact(adminUrl)}`);
  }

  // Roles are cluster-wide: ALTER ROLE and GRANT ... TO write pg_authid / pg_auth_members rows that
  // every database shares. Two runs at once (the live suites each build their own database and call
  // this script in beforeAll, in parallel) fail with "tuple concurrently updated" (NG-574), so the
  // whole run holds one cluster-wide lock.
  await withRoleDdlLock(adminUrl, async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();

    try {
      if (rollback) {
        // The system role holds membership in fabrika_app, so it goes first.
        await admin.query(loadSql(SYSTEM.rollbackFile));
        console.log(`✅ ${SYSTEM.role} removed. Drop ${SYSTEM.envKey} from .env to finish.`);
        await admin.query(loadSql(APP.rollbackFile));
        console.log(`✅ ${APP.role} removed. Drop ${APP.envKey} from .env to finish.`);
        return;
      }

      await provision(admin, adminUrl, dotenv, APP);
      await provision(admin, adminUrl, dotenv, SYSTEM);
    } finally {
      await admin.end();
    }
  });
}

/**
 * NG-574: the one lock every role-DDL run takes (this script, and nothing else writes these rows).
 * An advisory lock is scoped to the database it is taken in, so every run takes it on the same
 * database, `postgres` (present on every cluster and never dropped by a test), whatever database
 * its own URL names. The lock is the outermost one a run holds and it never waits for another
 * lock while holding it, so no wait cycle can form with the test-db locks (test-db-lock.ts).
 * Released when the connection closes, so a crashed run cannot leave it held.
 */
const ROLE_DDL_LOCK = 'cluster:rls-role-ddl';

async function withRoleDdlLock<T>(adminUrl: string, fn: () => Promise<T>): Promise<T> {
  const lockUrl = new URL(adminUrl);
  lockUrl.pathname = '/postgres';
  const lock = new pg.Client({ connectionString: lockUrl.toString() });
  await lock.connect();
  try {
    await lock.query('SELECT pg_advisory_lock(hashtext($1))', [ROLE_DDL_LOCK]);
    return await fn();
  } finally {
    await lock.end().catch(() => {});
  }
}

async function provision(admin: pg.Client, adminUrl: string, dotenv: Record<string, string>, spec: RoleSpec) {
  const { role, envKey } = spec;
  const { rows: existing } = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  const configuredUrl = process.env[envKey] ?? dotenv[envKey];

  if (existing.length > 0) {
    if (!configuredUrl) {
      throw new Error(
        `${role} already exists but ${envKey} is not set in this .env, so its password is unknown. ` +
          `Copy ${envKey} from the checkout that created the role. To rotate it instead, run ` +
          `pnpm db:rls-role:rollback and then pnpm db:rls-role; every other checkout must then copy the new value.`
      );
    }
    await assertRoleAttributes(admin, role);
    // Keep mode: the SQL re-asserts attributes and grants but never touches the
    // password, so the shared credential stays exactly as this .env knows it.
    await admin.query("SELECT set_config('fabrika.app_password_keep', 'on', false)");
    await admin.query(`SELECT set_config('fabrika.system_password_keep', 'on', false)`);
    await admin.query(loadSql(spec.sqlFile));
    const user = await proveLogin(onDatabase(configuredUrl, adminUrl), role, envKey);
    console.log(`✅ ${role} already exists; grants applied to this database. ${envKey} logs in as ${user}. Password left unchanged.`);
    return;
  }

  // Password: reuse the one already in .env so re-runs stay idempotent,
  // otherwise mint one and persist the connection string.
  let appUrl = configuredUrl;
  let password: string;
  if (appUrl) {
    password = decodeURIComponent(new URL(appUrl).password);
    if (!password) throw new Error(`${envKey} has no password component.`);
  } else {
    password = randomBytes(24).toString('base64url');
    const base = new URL(adminUrl);
    base.username = role;
    base.password = password;
    appUrl = base.toString();
    appendFileSync(ENV_PATH, `\n${spec.comment}\n${envKey}=${appUrl}\n`);
    console.log(`ℹ️  generated a password and appended ${envKey} to .env`);
  }

  // The password travels as a bound parameter into a session GUC, so it never
  // appears in the .sql file and never gets string-interpolated into DDL here.
  await admin.query('SELECT set_config($1, $2, false)', [spec.pwGuc, password]);
  await admin.query(loadSql(spec.sqlFile));

  await assertRoleAttributes(admin, role);
  const user = await proveLogin(appUrl, role, envKey);
  console.log(`✅ ${role} connects as ${user}.`);
  console.log(`   ${envKey}=${redact(appUrl)}`);
}

/** Prints the role row and refuses a role that would be exempt from RLS. */
async function assertRoleAttributes(admin: pg.Client, role: string) {
  const { rows } = await admin.query(
    'SELECT rolname, rolsuper, rolbypassrls, rolcanlogin, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = $1',
    [role]
  );
  if (rows.length === 0) throw new Error(`${role} was not created.`);
  console.table(rows);

  const row = rows[0];
  if (row.rolsuper || row.rolbypassrls) {
    throw new Error(`${role} is superuser/bypassrls — it would not be subject to RLS. Aborting.`);
  }
}

/**
 * Same credential and options, pointed at the server and database of the admin
 * URL. The grants were applied there, so the login proof must go there too
 * (TASK-MVNMZ521MJ3AD Ö1); the host and port of the .env URL are not used.
 */
function onDatabase(url: string, databaseUrl: string): string {
  const target = new URL(databaseUrl);
  const next = new URL(url);
  next.host = target.host;
  next.pathname = target.pathname;
  return next.toString();
}

/**
 * Proves the credential logs in AND can read a tenant table on this database;
 * returns the login user. A login alone proves nothing: a role can connect to a
 * database it has no table grants on (TASK-MVNMZ521MJ3AD).
 */
async function proveLogin(appUrl: string, role: string, envKey: string): Promise<string> {
  const appClient = new pg.Client({ connectionString: appUrl });
  try {
    await appClient.connect();
  } catch (error) {
    if ((error as { code?: string }).code === '28P01') {
      throw new Error(
        `${envKey} password does not match the ${role} role on this database. Another checkout likely ` +
          `set it last. Copy ${envKey} from that checkout's .env, or rotate with pnpm db:rls-role:rollback ` +
          `and then pnpm db:rls-role (other checkouts must then copy the new value).`
      );
    }
    throw error;
  }
  try {
    const who = await appClient.query('SELECT current_user, current_setting($1, true) AS tenant', ['app.tenant_id']);
    try {
      await appClient.query('SELECT 1 FROM "Tenant" LIMIT 1');
    } catch (error) {
      if ((error as { code?: string }).code === '42501') {
        throw new Error(
          `${role} logs in on this database but has no SELECT on "Tenant": the GRANTs in its SQL file ` +
            `did not reach this database. Run pnpm db:rls-role again and check the output above.`
        );
      }
      throw error;
    }
    return who.rows[0].current_user;
  } finally {
    await appClient.end();
  }
}

main().catch((error: unknown) => {
  console.error('❌', error instanceof Error ? error.message : error);
  process.exit(1);
});
