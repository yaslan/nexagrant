import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

/**
 * NG-423 K1 — the never-ok check's `known_since` is read on the WORKER's connection, with the
 * worker's role. Real Postgres, real roles, the real reader (`knownSinceOf`, src/lib/jobs/known-since.ts).
 *
 *   worker role (fabrika_jobs, owns graphile_worker)  reads the row                 → 48 h ago
 *   app role   (fabrika_app, what Prisma uses)        the same SELECT is refused    → 42501
 *
 * The second line is why the reader is not Prisma: production reads of `_private_known_crontabs`
 * as fabrika_app fail with "permission denied for schema graphile_worker" and the alert never fired.
 * Mutant: make `knownSinceOf` ignore its `helpers` and query through Prisma (fabrika_app) → the
 * first test goes red with that permission error.
 *
 * The fixture runs in a scratch database of its own (created and dropped by this suite), so the
 * `graphile_worker` schema it creates, owned by fabrika_jobs, never reaches the shared test database:
 * a leftover fabrika_jobs-owned schema there made the queue tests fail. The suite needs the throwaway
 * database guard (`requireRlsTestUrl`); it skips, or fails in CI, when Postgres is unreachable.
 */
const { rlsUrl: RLS_URL, ownerUrl: OWNER_URL } = await vi.hoisted(async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const path = resolve(process.cwd(), '.env');
  const read = (key: string): string | undefined => {
    if (!existsSync(path)) return undefined;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const t = line.trim();
      const i = t.indexOf('=');
      if (i > 0 && t.slice(0, i) === key) {
        const v = t.slice(i + 1).replace(/^["']|["']$/g, '');
        return v || undefined;
      }
    }
    return undefined;
  };
  const ownerUrl = process.env.DATABASE_URL ?? read('DATABASE_URL');
  const rlsUrl = process.env.DATABASE_URL_RLS_TEST ?? read('DATABASE_URL_RLS_TEST');
  // Prisma (src/lib/db.ts) reads DATABASE_URL: point it at the app role, as production does. A reader
  // that went back to Prisma would then be refused here (see the header's mutant).
  if (rlsUrl) process.env.DATABASE_URL = rlsUrl;
  return { rlsUrl, ownerUrl };
});

import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { knownSinceOf, scheduledSinceFrom } from '@/lib/jobs/known-since';
import { requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

const SUITE = 'call-changes known_since (worker role) live test';
const JOB_ID = 'k1-daily-calls';
const HOUR = 3_600_000;
const SINCE = new Date(Date.now() - 48 * HOUR);

const throwawayUrl = requireRlsTestUrl(RLS_URL, SUITE);
const OWNER = OWNER_URL ?? '';
/** Created by this suite and dropped in afterAll. The name is unique per run. */
const SCRATCH_DB = `fabrika_known_since_${randomBytes(4).toString('hex')}`;

/** The same connection string, pointed at another database on the same server. */
function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

let skipReason: string | undefined;
let admin: Client | undefined;
let ownerScratch: Client | undefined;
let workerRole: Client | undefined;
let appRole: Client | undefined;

async function probe(): Promise<string | undefined> {
  if (!throwawayUrl || !OWNER) return 'DATABASE_URL / DATABASE_URL_RLS_TEST is not set';
  admin = new Client({ connectionString: OWNER });
  try {
    await admin.connect();
  } catch (error) {
    return `Postgres is unreachable: ${error instanceof Error ? error.message : String(error)}`;
  }
  return undefined;
}

beforeAll(async () => {
  skipReason = await probe();
  if (skipReason) {
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  // Role for the worker, created once (NOLOGIN: only SET ROLE uses it). The owner creates it, so it may SET ROLE to it.
  await admin!.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_jobs') THEN CREATE ROLE fabrika_jobs NOLOGIN; END IF;
  END $$`);
  await admin!.query(`CREATE DATABASE "${SCRATCH_DB}"`);
  await admin!.query(`GRANT CONNECT, CREATE ON DATABASE "${SCRATCH_DB}" TO fabrika_jobs`);

  ownerScratch = new Client({ connectionString: withDatabase(OWNER, SCRATCH_DB) });
  await ownerScratch.connect();
  appRole = new Client({ connectionString: withDatabase(throwawayUrl!, SCRATCH_DB) });
  await appRole.connect();

  // The worker builds its own schema and table; here the same DDL, as the worker role.
  workerRole = new Client({ connectionString: withDatabase(OWNER, SCRATCH_DB) });
  await workerRole.connect();
  await workerRole.query('SET ROLE fabrika_jobs');
  await workerRole.query('CREATE SCHEMA graphile_worker');
  await workerRole.query(`CREATE TABLE graphile_worker._private_known_crontabs (
    identifier text PRIMARY KEY,
    known_since timestamptz NOT NULL DEFAULT now(),
    last_execution timestamptz
  )`);
  await workerRole.query(
    'INSERT INTO graphile_worker._private_known_crontabs (identifier, known_since) VALUES ($1, $2)',
    [JOB_ID, SINCE]
  );
});

afterAll(async () => {
  await workerRole?.end().catch(() => undefined);
  await appRole?.end().catch(() => undefined);
  await ownerScratch?.end().catch(() => undefined);
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH_DB}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
});

/** A helpers stand-in: `withPgClient` runs the callback on the given connection, as graphile-worker does. */
function helpersOn(client: Client) {
  return { withPgClient: <T,>(fn: (c: Client) => Promise<T>) => fn(client) } as unknown as Parameters<typeof knownSinceOf>[0];
}

describe('NG-423 K1: known_since is read with the worker role', () => {
  test('the worker connection (fabrika_jobs) reads the job’s known_since', async (ctx) => {
    if (skipReason) return ctx.skip();
    const since = await knownSinceOf(helpersOn(workerRole!), JOB_ID);
    expect(since).not.toBeNull();
    expect(since!.getTime()).toBe(SINCE.getTime());
  });

  test('the scheduled-since reader bound to the worker connection returns the same instant', async (ctx) => {
    if (skipReason) return ctx.skip();
    const reader = scheduledSinceFrom(helpersOn(workerRole!), JOB_ID);
    expect((await reader())!.getTime()).toBe(SINCE.getTime());
  });

  test('the app role (fabrika_app, Prisma’s role) is refused the same SELECT', async (ctx) => {
    if (skipReason) return ctx.skip();
    const who = await appRole!.query<{ u: string }>('select current_user as u');
    expect(who.rows[0]?.u).toBe('fabrika_app');
    await expect(
      appRole!.query('select known_since from graphile_worker._private_known_crontabs where identifier = $1', [JOB_ID])
    ).rejects.toMatchObject({ code: '42501' });
  });

  test('a reader wired to the app role fails, so the stale check cannot work on it', async (ctx) => {
    if (skipReason) return ctx.skip();
    await expect(knownSinceOf(helpersOn(appRole!), JOB_ID)).rejects.toMatchObject({ code: '42501' });
  });
});
