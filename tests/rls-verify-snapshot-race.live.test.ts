import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';
import { holdTestDbLocks, INTAKE_DDL_LOCKS, MIGRATION_OWNER_CHAIN_LOCK, withTestDbLock } from './helpers/test-db-lock';

/**
 * NG-569: rls:verify compared an expected count, taken earlier on the owner connection, with a
 * count the sealer took later. A concurrent AuditEvent commit in between (vitest writes AuditEvent
 * while rls:verify runs inside it) failed the gate with "system scope'ta 160/159 kiracısız satır"
 * and no leak behind it. Both counts now come from one exported snapshot.
 *
 * Measured here under a concurrent writer that commits a tenant-less AuditEvent row every few ms:
 *   1. consecutive runs stay green (the race is gone),
 *   2. a real read leak (tenant session sees tenant-less rows) is still red,
 *   3. a positive control that really misses rows (system scope hides some) is still red.
 * Runs on a database this file creates (as RUNBOOK §4 does) and drops; the shared one is untouched.
 */
const SUITE = 'rls:verify snapshot race';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const PRISMA = join(REPO, 'node_modules/.bin/prisma');
const OWNER_URL = envValue('DATABASE_URL');
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const SYSTEM_URL = envValue('DATABASE_URL_SYSTEM');
const DB = `ng569race_${Date.now()}_${randomUUID().slice(0, 8)}`;
const RACE_TYPE = 'ng569.race';

function onDatabase(url: string, database: string): string {
  const next = new URL(url);
  next.pathname = `/${database}`;
  return next.toString();
}

const roleOf = (url: string | undefined): string => decodeURIComponent(new URL(url ?? 'postgresql://x@h/d').username);
const quoteRole = (r: string): string => `"${r.replace(/"/g, '""')}"`;

const admin = new pg.Client({ connectionString: OWNER_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const HAS_DB =
  Boolean(OWNER_URL && RLS_URL && SYSTEM_URL) && (await admin.connect().then(() => true).catch(() => false));
if (!HAS_DB) skipOrFailInCi(SUITE, 'DATABASE_URL / DATABASE_URL_RLS_TEST / DATABASE_URL_SYSTEM is not set, or Postgres is unreachable');

type Run = { status: number | null; out: string };

function envFor(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DATABASE_URL: onDatabase(OWNER_URL!, DB),
    DATABASE_URL_RLS_TEST: onDatabase(RLS_URL!, DB),
    OWNER_DATABASE_URL: onDatabase(OWNER_URL!, DB),
    DATABASE_URL_SYSTEM: onDatabase(SYSTEM_URL!, DB),
    ...extra,
  };
}

/** Async on purpose: spawnSync would block the event loop and with it the concurrent writer. */
function run(bin: string, args: string[], extra: Record<string, string> = {}): Promise<Run> {
  return new Promise((done) => {
    // NG-617: own process group, so the wall-clock kill takes the tsx child AND the node it starts
    // (killing only the direct child left an rls:verify orphan holding its lock for 16 minutes).
    const child = spawn(bin, args, { cwd: REPO, env: envFor(extra), detached: true });
    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }, 240_000);
    let out = '';
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    child.stderr.on('data', (b: Buffer) => (out += b.toString()));
    child.on('error', (e) => (out += String(e)));
    child.on('close', (status) => {
      clearTimeout(timer);
      done({ status, out });
    });
  });
}

async function must(bin: string, args: string[], extra: Record<string, string> = {}): Promise<void> {
  const r = await run(bin, args, extra);
  if (r.status !== 0) throw new Error(`${args.join(' ')} exited ${r.status}: ${r.out.slice(-3000)}`);
}

/** As `ops.sh` runs it: DATABASE_URL is the app role, the row counts come from OWNER_DATABASE_URL. */
const verify = () => run(TSX, ['scripts/check-rls-live.ts', '--require-db'], { DATABASE_URL: onDatabase(RLS_URL!, DB) });

/**
 * Commits one tenant-less AuditEvent row every ~2 ms until stopped; returns how many it wrote.
 * Resolves once the first row is committed: rls:verify measures the NULL rows only on a table that
 * holds one, so a run that counted before a slow first commit skipped the check (NG-611 full run).
 */
async function startWriter(client: pg.Client): Promise<{ stop: () => Promise<number> }> {
  let running = true;
  let written = 0;
  let firstCommitted = () => {};
  const first = new Promise<void>((done) => (firstCommitted = done));
  const loop = (async () => {
    while (running) {
      await client.query(`INSERT INTO "AuditEvent" (id, "tenantId", type) VALUES ($1, NULL, $2)`, [
        `ng569-${randomUUID()}`,
        RACE_TYPE,
      ]);
      written += 1;
      firstCommitted();
      await sleep(2);
    }
  })();
  // A failing insert rejects the loop, and with it the start.
  await Promise.race([first, loop]);
  return {
    stop: async () => {
      running = false;
      await loop;
      return written;
    },
  };
}

describe.skipIf(!HAS_DB)('NG-569: ' + SUITE, () => {
  let created = false;
  let owner: pg.Client;
  let writerConn: pg.Client;
  let releaseIntakeLocks: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    // NG-646 R-1: check-rls-live scans every rls_verify_probe_* role cluster-wide; hold the intake locks the
    // privilege file holds while it makes a privileged probe role, so no run here meets one (INTAKE → MIGRATION order).
    releaseIntakeLocks = await holdTestDbLocks(OWNER_URL!, INTAKE_DDL_LOCKS);
    await admin.query(`CREATE DATABASE "${DB}"`);
    created = true;
    await must(PRISMA, ['db', 'push']);
    await must(TSX, ['scripts/setup-rls-role.ts']);
    await must(TSX, ['scripts/apply-rls.ts']);
    await withTestDbLock(OWNER_URL!, MIGRATION_OWNER_CHAIN_LOCK, async () => must('scripts/apply-migrations.sh', []));
    await must(TSX, ['scripts/apply-rls.ts']);
    await must(TSX, ['prisma/seed.ts'], { SEED_DEMO: 'true' });
    owner = new pg.Client({ connectionString: onDatabase(OWNER_URL!, DB) });
    writerConn = new pg.Client({ connectionString: onDatabase(OWNER_URL!, DB) });
    await owner.connect();
    await writerConn.connect();
    // The NULL-row control runs only on a table that also holds a tenant row (populatedTables);
    // in the gate vitest provides it, here one row does.
    await owner.query(
      `INSERT INTO "AuditEvent" (id, "tenantId", type) SELECT $1, id, $2 FROM "Tenant" ORDER BY id LIMIT 1`,
      [`ng569-tenant-${randomUUID()}`, RACE_TYPE]
    );
  }, 1_200_000);

  afterAll(async () => {
    await owner?.end().catch(() => {});
    await writerConn?.end().catch(() => {});
    if (created) await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
    await admin.end();
    await releaseIntakeLocks?.();
  });

  it('stays green over 10 consecutive runs while tenant-less AuditEvent rows are committed concurrently', async () => {
    const writer = await startWriter(writerConn);
    const runs: Run[] = [];
    try {
      for (let i = 0; i < 10; i += 1) runs.push(await verify());
    } finally {
      const written = await writer.stop();
      // The race was really exercised: rows landed while the runs were counting.
      expect(written).toBeGreaterThan(50);
    }
    for (const r of runs) {
      expect(r.out, r.out.slice(-3000)).toContain("AuditEvent system scope'ta");
      expect(r.out, r.out.slice(-3000)).toContain('sahip sayımıyla tek snapshot');
      expect(r.out).not.toContain('kiracısız satır okunuyor');
      expect(r.status, r.out.slice(-3000)).toBe(0);
    }
  }, 600_000);

  it('a tenant session that reads tenant-less rows is still red under the same writer', async () => {
    await owner.query(
      `CREATE POLICY ng569_leak ON "AuditEvent" FOR SELECT TO ${quoteRole(roleOf(RLS_URL))} USING ("tenantId" IS NULL)`
    );
    const writer = await startWriter(writerConn);
    try {
      const r = await verify();
      expect(r.out, r.out.slice(-3000)).toContain('KİRACI İZOLASYONU UYGULANMIYOR');
      expect(r.out, r.out.slice(-3000)).toMatch(/AuditEvent: kiracı bağlamında tenantId NULL olan \d+ satır okunuyor/);
      expect(r.status).toBe(1);
    } finally {
      await writer.stop();
      await owner.query('DROP POLICY IF EXISTS ng569_leak ON "AuditEvent"');
    }
  }, 300_000);

  it('a system scope that misses tenant-less rows is still red (equality stays exact)', async () => {
    // Hides the writer's rows from the sealer only: the owner still counts them in the same snapshot.
    await owner.query(
      `CREATE POLICY ng569_hide ON "AuditEvent" AS RESTRICTIVE FOR SELECT TO ${quoteRole(roleOf(SYSTEM_URL))} USING (type <> '${RACE_TYPE}')`
    );
    const writer = await startWriter(writerConn);
    try {
      const r = await verify();
      expect(r.out, r.out.slice(-3000)).toMatch(/AuditEvent: system scope'ta \d+\/\d+ kiracısız satır okunuyor \(tek snapshot\) — platform görünümü eksik/);
      expect(r.status).toBe(1);
    } finally {
      await writer.stop();
      await owner.query('DROP POLICY IF EXISTS ng569_hide ON "AuditEvent"');
    }
  }, 300_000);
});
