import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';
import { systemRlsUrl } from './helpers/system-role';

/**
 * FO-251 (TASK-MVUPDPI22QCAX) — `pnpm db:seed` on an empty database, as a
 * production deploy runs it and as CI/e2e run it.
 *
 * The seed used to be one block: on a fresh production database it either left
 * the plan and module catalogue empty or opened `demo-tenant` with its demo
 * users. Now reference data is written on every run and the demo part only
 * when SEED_DEMO is on (default: on outside production, off in it).
 *
 * The real script runs as a child process against a database this file creates
 * (`prisma db push`, the first step of scripts/db-setup.sh) and drops again;
 * the shared database is never seeded. Each mode runs twice, and the row counts
 * of *every* table in the schema after the second run must equal the first:
 * the seed stays idempotent, demo tables included (FO-296).
 * FO-296 also runs the seed with no NODE_ENV at all (a server-shell
 * `pnpm db:seed`): with SEED_DEMO unset that must write no demo data.
 * `.live`: needs the docker-compose Postgres (`pnpm db:setup`).
 */

const SUITE = 'seed demo split live test';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const PRISMA = join(REPO, 'node_modules/.bin/prisma');
const ADMIN_URL = envValue('DATABASE_URL');
const DB = `fo251seed_${Date.now()}_${randomUUID().slice(0, 8)}`;

const REFERENCE = ['Plan', 'PlanVersion', 'ModuleCatalog', 'AddOnCatalog', 'Programme', 'ConceptTemplate', 'InterregRubric'] as const;
/** Every table a demo writer in prisma/seed*.ts fills (BlogPost: launch posts are reference, counted for idempotency). */
const DEMO = [
  'Tenant',
  'User',
  'Membership',
  'Workspace',
  'Subscription',
  'ModuleState',
  'Call',
  'Topic',
  'TopicMatch',
  'TopicStat',
  'Opportunity',
  'GateDecision',
  'Proposal',
  'Effort',
  'Evaluation',
  'Criterion',
  'Score',
  'Reviewer',
  'ConsortiumSeat',
  'Feedback',
] as const;
type Table = (typeof REFERENCE)[number] | (typeof DEMO)[number] | 'BlogPost';
/** Row count per table, for every base table in the scratch schema (named ones guaranteed present). */
type Counts = Record<Table, number> & Record<string, number>;

function withDatabase(base: string, database: string): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
}

function serverUrl(database: string): string {
  return withDatabase(ADMIN_URL as string, database);
}

const systemUrl = systemRlsUrl();
const rlsTestUrl = envValue('DATABASE_URL_RLS_TEST');

type Run = { status: number | null; output: string };
type SeedEnv = { NODE_ENV: 'development' | 'test' | 'production' | undefined; SEED_DEMO: '' | 'true' | 'false' };

/**
 * The real child process, with exactly the NODE_ENV / SEED_DEMO given (blank
 * SEED_DEMO = unset, so ./.env cannot fill it). `NODE_ENV: undefined` removes
 * the variable and points dotenv at a file that does not exist, so neither
 * vitest's NODE_ENV=test nor a NODE_ENV line in ./.env leaks in.
 */
function run(bin: string, args: string[], env: SeedEnv): Run {
  const { NODE_ENV, SEED_DEMO } = env;
  // A plain record: Next types NODE_ENV on ProcessEnv as read-only and required.
  // The seed's sealed writes (withSystemScope → systemDbClient) read DATABASE_URL_SYSTEM. It must point at the
  // SAME scratch database as DATABASE_URL, with the fabrika_system login; inherited from the shared
  // .env it wrote the identity row to the shared database and the membership FK then failed on the scratch one.
  const childEnv: Record<string, string | undefined> = { ...process.env, DATABASE_URL: serverUrl(DB), SEED_DEMO };
  if (systemUrl) childEnv.DATABASE_URL_SYSTEM = withDatabase(systemUrl, DB);
  else delete childEnv.DATABASE_URL_SYSTEM;
  if (rlsTestUrl) childEnv.DATABASE_URL_RLS_TEST = withDatabase(rlsTestUrl, DB);
  if (NODE_ENV === undefined) {
    delete childEnv.NODE_ENV;
    childEnv.DOTENV_CONFIG_PATH = join(REPO, `.env.fo296-absent-${randomUUID()}`);
  } else {
    childEnv.NODE_ENV = NODE_ENV;
  }
  // NG-40 sec F2: a production process (or one with no NODE_ENV, round 3) refuses the published
  // fixture key the gate exports. These children are seeds on a scratch database, so they get a throwaway key of their own.
  if (NODE_ENV === 'production' || NODE_ENV === undefined) childEnv.TAX_ID_ENCRYPTION_KEY = 'b'.repeat(64);
  // NG-502 Ö-3: production also refuses to start without its own opt-out key; a throwaway one here too.
  if (NODE_ENV === 'production') childEnv.EMAIL_OPTOUT_SECRET = 'c'.repeat(44);
  const r = spawnSync(bin, args, { cwd: REPO, env: childEnv as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 300_000 });
  return { status: r.status, output: `${r.stdout}${r.stderr}${r.error ? String(r.error) : ''}` };
}
const seed = (env: SeedEnv) => run(TSX, ['prisma/seed.ts'], env);

const admin = ADMIN_URL ? new pg.Client({ connectionString: serverUrl('postgres') }) : undefined;
let reachable = false;
if (admin) {
  await admin.connect().then(
    () => (reachable = true),
    () => undefined
  );
}
if (!reachable) {
  await admin?.end().catch(() => undefined);
  skipOrFailInCi(SUITE, ADMIN_URL ? 'database unavailable' : 'DATABASE_URL is not set');
}

describe.skipIf(!reachable)(SUITE, () => {
  let created = false;
  let push: Run | undefined;
  let roles: Run | undefined;
  let rls: Run | undefined;
  const runs: Record<string, Run> = {};
  const counts: Record<string, Counts> = {};
  let demoTenantAfterReference = -1;
  let demoTenantAfterDefault = -1;

  async function onDb<T extends pg.QueryResultRow>(sql: string): Promise<T[]> {
    const client = new pg.Client({ connectionString: serverUrl(DB) });
    await client.connect();
    try {
      return (await client.query<T>(sql)).rows;
    } finally {
      await client.end();
    }
  }
  let tables: string[] = [];
  async function snapshot(): Promise<Counts> {
    const sql = tables.map((t) => `(SELECT count(*)::int FROM "${t}") AS "${t}"`).join(', ');
    return (await onDb<Counts>(`SELECT ${sql}`))[0]!;
  }
  const demoTenantRows = async () =>
    (await onDb<{ n: number }>(`SELECT count(*)::int AS n FROM "Tenant" WHERE id = 'demo-tenant'`))[0]!.n;

  beforeAll(async () => {
    await admin!.query(`CREATE DATABASE "${DB}"`);
    created = true;
    push = run(PRISMA, ['db', 'push'], { NODE_ENV: 'test', SEED_DEMO: '' });
    if (push.status !== 0) return;
    // db-setup.sh order: push → db:rls-role → db:rls. The seed writes User through the fabrika_system pool,
    // which inherits fabrika_app's table grants, and those grants are laid down by db:rls-role on THIS database.
    // Both URLs are passed explicitly so setup-rls-role reuses the checkout's passwords and never appends to .env.
    if (!rlsTestUrl || !systemUrl) {
      roles = { status: 1, output: 'DATABASE_URL_RLS_TEST / DATABASE_URL_SYSTEM not set: refusing db:rls-role (it would write .env)' };
      return;
    }
    roles = run(TSX, ['scripts/setup-rls-role.ts'], { NODE_ENV: 'test', SEED_DEMO: '' });
    if (roles.status !== 0) return;
    // db:setup applies the RLS policies and enter_system_scope() before it seeds (scripts/db-setup.sh). The seed
    // writes User through withSystemScope (NG-126 fix2), so the scratch schema needs the same functions.
    rls = run(TSX, ['scripts/apply-rls.ts'], { NODE_ENV: 'test', SEED_DEMO: '' });
    if (rls.status !== 0) return;
    tables = (
      await onDb<{ t: string }>(
        `SELECT table_name AS t FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations'
          ORDER BY table_name`
      )
    ).map((r) => r.t);

    // A production deploy: NODE_ENV=production, SEED_DEMO unset.
    for (const i of [1, 2]) {
      runs[`prod${i}`] = seed({ NODE_ENV: 'production', SEED_DEMO: '' });
      counts[`prod${i}`] = await snapshot();
    }
    demoTenantAfterReference = await demoTenantRows();
    // FO-296: a server-shell seed with no NODE_ENV and SEED_DEMO unset.
    runs.noNodeEnv = seed({ NODE_ENV: undefined, SEED_DEMO: '' });
    counts.noNodeEnv = await snapshot();
    // Explicit off outside production.
    runs.off = seed({ NODE_ENV: 'test', SEED_DEMO: 'false' });
    counts.off = await snapshot();
    // CI / e2e / pnpm db:seed: SEED_DEMO unset outside production.
    for (const i of [1, 2]) {
      runs[`default${i}`] = seed({ NODE_ENV: 'test', SEED_DEMO: '' });
      counts[`default${i}`] = await snapshot();
    }
    demoTenantAfterDefault = await demoTenantRows();
  }, 900_000);

  afterAll(async () => {
    if (admin) {
      if (created) await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  }, 120_000);

  it('builds the scratch schema and counts every named table', () => {
    expect(push?.status, push?.output).toBe(0);
    expect(roles?.status, roles?.output).toBe(0);
    expect(rls?.status, rls?.output).toBe(0);
    for (const t of [...REFERENCE, ...DEMO, 'BlogPost']) expect(tables, t).toContain(t);
  });

  it('production default: reference data written, no demo tenant, no users', () => {
    for (const k of ['prod1', 'prod2']) {
      expect(runs[k]?.status, runs[k]?.output).toBe(0);
      expect(runs[k]?.output).toContain('reference data only');
    }
    const c = counts.prod1!;
    for (const t of REFERENCE) expect(c[t], t).toBeGreaterThan(0);
    expect(demoTenantAfterReference).toBe(0);
    expect(Object.fromEntries(DEMO.map((t) => [t, c[t]]))).toEqual(Object.fromEntries(DEMO.map((t) => [t, 0])));
  });

  it('no NODE_ENV and SEED_DEMO unset: reference data only, same rows as production (fail closed)', () => {
    expect(runs.noNodeEnv?.status, runs.noNodeEnv?.output).toBe(0);
    expect(runs.noNodeEnv?.output).toContain('reference data only');
    expect(counts.noNodeEnv).toEqual(counts.prod1);
  });

  it('reference-only run is idempotent', () => {
    expect(counts.prod2).toEqual(counts.prod1);
  });

  it('SEED_DEMO=false outside production writes no demo data either', () => {
    expect(runs.off?.status, runs.off?.output).toBe(0);
    expect(counts.off).toEqual(counts.prod1);
  });

  it('default outside production keeps the old behaviour: demo tenant, users, calls, opportunities', () => {
    for (const k of ['default1', 'default2']) {
      expect(runs[k]?.status, runs[k]?.output).toBe(0);
      expect(runs[k]?.output).toContain('Seeding completed with E10 data.');
    }
    expect(demoTenantAfterDefault).toBe(1);
    const c = counts.default1!;
    for (const t of ['User', 'Membership', 'ModuleState', 'Call', 'Opportunity', 'Proposal', 'Effort', 'Evaluation', 'Feedback'] as const) {
      expect(c[t], t).toBeGreaterThan(0);
    }
    // Reference rows are the same ones, not a second copy.
    for (const t of REFERENCE) expect(c[t], t).toBe(counts.prod1![t]);
  });

  it('full run is idempotent', () => {
    expect(counts.default2).toEqual(counts.default1);
  });
});
