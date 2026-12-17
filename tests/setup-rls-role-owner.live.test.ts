import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-581 — `pnpm db:rls-role` run by a schema owner that is NOT a superuser.
 *
 * The live owner (`fabrika_owner`) is NOSUPERUSER + BYPASSRLS + CREATEROLE. Postgres refuses any
 * `ALTER ROLE … NOSUPERUSER` from such a role, even when the role already is NOSUPERUSER: "permission
 * denied to alter role". CI runs db:rls-role as the superuser, so only the second run on a live-shaped
 * owner exposes it. This suite creates that owner (a superuser is needed for CREATE ROLE, as in CI),
 * gives it its own fresh database, and runs the real script twice as that owner.
 *
 * The app and system roles are cluster-wide and shared with every other suite, so they are never
 * created or dropped here: the script runs in keep mode against them (passwords from .env). Only the
 * temporary owner role and the database this file creates are dropped.
 */

const SUITE = 'db:rls-role non-superuser owner live test';
const REPO = resolve(import.meta.dirname, '..');
const SCRIPT = join(REPO, 'scripts/setup-rls-role.ts');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const ADMIN_URL = envValue('DATABASE_URL');
const APP_URL = envValue('DATABASE_URL_RLS_TEST') ?? '';
const SYSTEM_URL = envValue('DATABASE_URL_SYSTEM') ?? '';
const RUN = `${Date.now()}_${randomUUID().slice(0, 8)}`.replace(/-/g, '');
const OWNER = `fo581own_${RUN}`;
const DB = `fo581db_${RUN}`;
// Hex only: it goes into a quoted CREATE ROLE literal, so no character needs escaping.
const OWNER_PW = randomBytes(18).toString('hex');

function serverUrl(database: string, source: string): string {
  const url = new URL(source);
  url.pathname = `/${database}`;
  return url.toString();
}

function ownerUrl(): string {
  const url = new URL(serverUrl(DB, ADMIN_URL as string));
  url.username = OWNER;
  url.password = OWNER_PW;
  return url.toString();
}

/** Runs the real script from a scratch directory with an explicit environment, as the owner. */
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

const admin = ADMIN_URL ? new pg.Client({ connectionString: serverUrl('postgres', ADMIN_URL) }) : undefined;
let reachable = false;
if (admin) {
  await admin.connect().then(
    () => (reachable = true),
    () => undefined
  );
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
  await admin?.end().catch(() => undefined);
  skipOrFailInCi(SUITE, missing);
}
const ready = reachable && APP_URL !== '' && SYSTEM_URL !== '';

describe.skipIf(!ready)(SUITE, () => {
  let scratch = '';
  let run1: { status: number | null; output: string } | undefined;
  let run2: { status: number | null; output: string } | undefined;

  beforeAll(async () => {
    // The temporary owner is created the way the live one is: LOGIN, BYPASSRLS, CREATEROLE, NOSUPERUSER.
    const { rows } = await admin!.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
    if (!rows[0]?.rolsuper) {
      throw new Error(`${SUITE}: DATABASE_URL must be a superuser to CREATE ROLE ${OWNER}; it is not.`);
    }
    await admin!.query(
      `CREATE ROLE "${OWNER}" LOGIN NOSUPERUSER BYPASSRLS CREATEROLE NOCREATEDB PASSWORD '${OWNER_PW}'`
    );
    await admin!.query(`CREATE DATABASE "${DB}" OWNER "${OWNER}"`);
    // In the live cluster the owner CREATED fabrika_app and fabrika_system, so it holds the admin row
    // Postgres gives a creator: ADMIN, not INHERIT, not SET. CI creates the shared roles as superuser, so
    // this test gives the owner that same row (the superuser stands in for the creator). Without it the
    // owner cannot GRANT the roles to each other at all, which is not the live situation.
    for (const role of ['fabrika_app', 'fabrika_system']) {
      await admin!.query(`GRANT "${role}" TO "${OWNER}" WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`);
    }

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
    run1 = runScript(scratch, env);
    run2 = runScript(scratch, env);
  }, 300_000);

  afterAll(async () => {
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${OWNER}"`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }, 120_000);

  it('a non-superuser owner runs db:rls-role and exits 0 (first run)', () => {
    expect(run1?.status, run1?.output).toBe(0);
  }, 120_000);

  it('the same owner runs db:rls-role a second time and exits 0 without ALTER ROLE permission denied', () => {
    expect(run2?.output).not.toContain('permission denied to alter role');
    expect(run2?.status, run2?.output).toBe(0);
    expect(run2?.output).toContain('Password left unchanged');
  }, 120_000);
});
