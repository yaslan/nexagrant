import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { envValue } from './helpers/dotenv';
import { isLocalDbUrl, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-394 (NG-243 review Ö-1) — tests/helpers/ddl-restore-guard.ts restores a committed mutation when
 * the test process is killed with SIGKILL, where no `finally` runs.
 *
 * A fixture process (helpers/ddl-restore-guard-fixture.mts) commits `create schema ng394_guard_<run>`
 * and waits. This file kills its whole process group with SIGKILL, as a gate timeout or a closed pane
 * does, and reads the catalogue. With the guard the schema is gone within seconds; without it (the
 * pre-NG-394 shape, kept here as the control) it stays. Its own schema only, not a table in public
 * (a parallel rls:verify flags any public table without RLS), so any local database is fine; it is
 * dropped in afterAll whatever happens. Process groups and SIGKILL: not on Windows.
 */
const SUITE = 'ddl-restore-guard live test';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const FIXTURE = join(REPO, 'tests/helpers/ddl-restore-guard-fixture.mts');
const OWNER_URL = envValue('DATABASE_URL');
const POSIX = process.platform !== 'win32';

const admin = new pg.Client({ connectionString: OWNER_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const REACHABLE = Boolean(OWNER_URL) && POSIX && (await admin.connect().then(() => true).catch(() => false));
if (!POSIX) skipOrFailInCi(SUITE, 'needs POSIX process groups and SIGKILL');
else if (!OWNER_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
else if (!REACHABLE) skipOrFailInCi(SUITE, 'Postgres is unreachable');
const LOCAL = REACHABLE && isLocalDbUrl(OWNER_URL!);
if (REACHABLE && !LOCAL) skipOrFailInCi(SUITE, 'DATABASE_URL is not a local database; this suite runs DDL');
const HAS_DB = REACHABLE && LOCAL;

const tables: string[] = [];
const newTable = (): string => {
  const t = `ng394_guard_${randomBytes(4).toString('hex')}`;
  tables.push(t);
  return t;
};
const exists = async (t: string): Promise<boolean> => ((await admin.query('select 1 from pg_namespace where nspname = $1', [t])).rowCount ?? 0) > 0;

/** Starts the fixture in its own process group; resolves once it printed `marker`. */
function startFixture(mode: string, table: string, marker: string): Promise<{ pid: number; exited: Promise<number | null> }> {
  const child = spawn(TSX, [FIXTURE], {
    cwd: REPO,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, FIXTURE_URL: OWNER_URL, FIXTURE_SCHEMA: table, FIXTURE_MODE: mode },
  });
  const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
  let out = '';
  return new Promise((ready, fail) => {
    const timer = setTimeout(() => fail(new Error(`fixture ${mode}: no ${marker} in 30 s\n${out}`)), 30_000);
    const onData = (d: Buffer): void => {
      out += d.toString();
      if (out.includes(marker)) {
        clearTimeout(timer);
        ready({ pid: child.pid!, exited });
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    void exited.then((code) => {
      clearTimeout(timer);
      if (!out.includes(marker)) fail(new Error(`fixture ${mode} exited ${String(code)} before ${marker}\n${out}`));
    });
  });
}

/** Polls until `t` is gone or `ms` passed; returns whether it is gone. */
async function goneWithin(t: string, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!(await exists(t))) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return !(await exists(t));
}

describe.skipIf(!HAS_DB)('NG-394: withDdlRestoreGuard survives kill -9 of the test process', () => {
  afterAll(async () => {
    for (const t of tables) await admin.query(`drop schema if exists ${t} cascade`).catch(() => {});
    await admin.end();
  });

  it('control: without the guard, kill -9 of the process group leaves the committed mutation', async () => {
    const t = newTable();
    const { pid, exited } = await startFixture('bare-hang', t, 'MUTATED');
    expect(await exists(t)).toBe(true);
    process.kill(-pid, 'SIGKILL');
    await exited;
    expect(await goneWithin(t, 3_000), 'nothing restores it: this is what NG-394 fixes').toBe(false);
  }, 60_000);

  it('with the guard, kill -9 of the process group restores it', async () => {
    const t = newTable();
    const { pid, exited } = await startFixture('guard-hang', t, 'MUTATED');
    expect(await exists(t)).toBe(true);
    process.kill(-pid, 'SIGKILL');
    await exited;
    expect(await goneWithin(t, 15_000), 'the watchdog runs the restore SQL').toBe(true);
  }, 60_000);

  it('with the guard, a test that returns disarms it: the restore SQL does not run', async () => {
    const t = newTable();
    const { exited } = await startFixture('guard-return', t, 'DONE');
    expect(await exited).toBe(0);
    expect(await goneWithin(t, 3_000), 'disarmed watchdog must not touch the database').toBe(false);
  }, 60_000);
});
