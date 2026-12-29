import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';
import { probeRoleNamesIn, roleExists } from './helpers/probe-role';
import { INTAKE_DDL_LOCKS, INTAKE_LOCK_WAIT_MS, MIGRATION_OWNER_CHAIN_LOCK, withTestDbLock, withTestDbLocks } from './helpers/test-db-lock';

/**
 * NG-528 F1: a partial measurement is not a pass. `ops.sh verify` decides by the exit code, so
 * "⚠ not green" with exit 0 was still green to the operator.
 *   B: no tenant row (a first install), reads unmeasured: exit 1, unless --allow-empty says so.
 *   C: no AiUsageLog, writes unmeasured: exit 1 always.
 * NG-619: a table with only tenantless rows is measured too, and unmeasured tables are named.
 * Runs against a database this file creates the way RUNBOOK §4 does (push, rls-role, rls, migrate,
 * rls, seed) and drops again; the shared database is never emptied or altered.
 */
const SUITE = 'rls:verify partial measurement';
const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules/.bin/tsx');
const PRISMA = join(REPO, 'node_modules/.bin/prisma');
const OWNER_URL = envValue('DATABASE_URL');
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
// NG-529 (ADR-0013): sealed writes (withSystemScope) log in through DATABASE_URL_SYSTEM. It must
// point at the scratch database too, or seed.ts writes User in the shared DB and Membership here.
const SYSTEM_URL = envValue('DATABASE_URL_SYSTEM');
const DB = `ng528empty_${Date.now()}_${randomUUID().slice(0, 8)}`;

function onDatabase(url: string, database: string): string {
  const next = new URL(url);
  next.pathname = `/${database}`;
  return next.toString();
}

const admin = new pg.Client({ connectionString: OWNER_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const HAS_DB = Boolean(OWNER_URL && RLS_URL) && (await admin.connect().then(() => true).catch(() => false));
if (!HAS_DB) skipOrFailInCi(SUITE, 'DATABASE_URL / DATABASE_URL_RLS_TEST is not set, or Postgres is unreachable');

type Run = { status: number | null; out: string };

function run(bin: string, args: string[], env: Record<string, string> = {}): Run {
  const r = spawnSync(bin, args, {
    cwd: REPO,
    env: {
      ...process.env,
      DATABASE_URL: onDatabase(OWNER_URL!, DB),
      DATABASE_URL_RLS_TEST: onDatabase(RLS_URL!, DB),
      OWNER_DATABASE_URL: onDatabase(OWNER_URL!, DB),
      ...(SYSTEM_URL ? { DATABASE_URL_SYSTEM: onDatabase(SYSTEM_URL, DB) } : {}),
      ...env,
    },
    encoding: 'utf8',
    timeout: 240_000,
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}${r.error ? String(r.error) : ''}` };
}

function must(bin: string, args: string[], env: Record<string, string> = {}): void {
  const r = run(bin, args, env);
  if (r.status !== 0) throw new Error(`${args.join(' ')} exited ${r.status}: ${r.out.slice(-3000)}`);
}

/**
 * NG-646 R-1: one check run, under the intake locks, for that run only. The privilege file makes its
 * SUPERUSER/BYPASSRLS probe role under the same locks, so no run here sees such a role.
 */
const underIntake = <T,>(fn: () => T): Promise<T> => withTestDbLocks(OWNER_URL!, INTAKE_DDL_LOCKS, async () => fn());

/** As `ops.sh` runs it: DATABASE_URL is the app role, the row counts come from OWNER_DATABASE_URL. */
const verify = (...flags: string[]): Promise<Run> =>
  underIntake(() => run(TSX, ['scripts/check-rls-live.ts', '--require-db', ...flags], { DATABASE_URL: onDatabase(RLS_URL!, DB) }));

/** No app-role URL: the script has to create the probe role, then drop it again. */
const verifyWithProbeRole = (): Promise<Run> =>
  underIntake(() => run(TSX, ['scripts/check-rls-live.ts', '--require-db'], { DATABASE_URL_RLS_TEST: '' }));

describe.skipIf(!HAS_DB)('NG-528: ' + SUITE, () => {
  let created = false;

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE "${DB}"`);
    created = true;
    must(PRISMA, ['db', 'push']);
    must(TSX, ['scripts/setup-rls-role.ts']);
    must(TSX, ['scripts/apply-rls.ts']);
    // apply-migrations refuses while migration-owner-chain.live holds its role-wide setting.
    await withTestDbLock(OWNER_URL!, MIGRATION_OWNER_CHAIN_LOCK, async () => must('scripts/apply-migrations.sh', []));
    must(TSX, ['scripts/apply-rls.ts']);
    must(TSX, ['prisma/seed.ts'], { SEED_DEMO: 'false' });
  }, 1_200_000);

  afterAll(async () => {
    if (created) await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
    await admin.end();
  });

  // The cases run in order: the later ones drop AiUsageLog from this database.
  it('B: exits 1 when no table holds a tenant row', async () => {
    const { status, out } = await verify();

    expect(out, out.slice(-3000)).toContain('okuma ÖLÇÜLMEDİ');
    expect(out).toContain('yazma AiUsageLog üzerinde');
    expect(out).not.toContain('✅');
    expect(status, out.slice(-3000)).toBe(1);
  }, 180_000 + INTAKE_LOCK_WAIT_MS);

  it('B + --allow-empty: exits 0 and still says it is not green', async () => {
    const { status, out } = await verify('--allow-empty');

    expect(out, out.slice(-3000)).toContain('⚠  KISMİ ÖLÇÜM, yeşil değil');
    expect(out).toContain('okuma ÖLÇÜLMEDİ');
    expect(out).not.toContain('✅');
    expect(status, out.slice(-3000)).toBe(0);
  }, 180_000 + INTAKE_LOCK_WAIT_MS);

  /** Runs `fn` on the owner connection of this file's database. */
  const asOwner = async (fn: (client: pg.Client) => Promise<void>): Promise<void> => {
    const client = new pg.Client({ connectionString: onDatabase(OWNER_URL!, DB) });
    await client.connect();
    try {
      await fn(client);
    } finally {
      await client.end();
    }
  };

  // NG-619: these cases run before any tenant row exists, so AuditEvent holds tenantless rows only.
  it('NG-619: names what it did not read, and lists the tables shared on purpose', async () => {
    await asOwner(async (client) => {
      await client.query(`INSERT INTO "AuditEvent" (id, "tenantId", type, "createdAt") VALUES ('ng619-null', NULL, 'ng619.null', now())`);
      expect((await client.query('SELECT 1 FROM "AuditEvent" WHERE "tenantId" IS NOT NULL')).rowCount).toBe(0);
    });
    const { status, out } = await verify('--allow-empty');

    expect(out, out.slice(-3000)).toMatch(/okuma \(NULL\): AuditEvent kiracı bağlamında [1-9]\d* kiracısız satırın hiçbirini görmedi/);
    expect(out).toMatch(/yalnız kiracısız satır var, kendi kiracısıyla okuma ölçülmedi: AuditEvent/);
    expect(out).toMatch(/satır yok, okuma ölçülmedi \(\d+ tablo\): .*Membership/);
    for (const t of ['Chunk', 'ConceptTemplate', 'Document']) expect(out).toContain(`paylaşımlı tablo: ${t} —`);
    // Tenantless rows alone are not a measured isolation: the verdict stays partial.
    expect(out).toContain('okuma ÖLÇÜLMEDİ');
    expect(status, out.slice(-3000)).toBe(0);
    expect((await verify()).status).toBe(1);
  }, 180_000 + INTAKE_LOCK_WAIT_MS);

  it.each([
    // The leak sec-gnd planted (NG-617 evidence): open to everyone.
    { name: 'every session', using: 'true', finding: 'AuditEvent: kiracı bağlamı YOKKEN' },
    // Open only inside a tenant context: the read without a context sees 0 rows.
    {
      name: 'any tenant context',
      using: `"tenantId" IS NULL AND coalesce(current_setting('app.tenant_id', true), '') <> ''`,
      finding: 'AuditEvent: kiracı bağlamında tenantId NULL olan',
    },
  ])('NG-619: a leak to $name on a table with only tenantless rows is red', async ({ using, finding }) => {
    await asOwner(async (client) => {
      await client.query(`CREATE POLICY ng619_leak ON "AuditEvent" FOR SELECT USING (${using})`);
      try {
        const { status, out } = await verify('--allow-empty');
        expect(out, out.slice(-3000)).toContain(finding);
        expect(status, out.slice(-3000)).toBe(1);
      } finally {
        await client.query('DROP POLICY ng619_leak ON "AuditEvent"');
      }
    });
  }, 180_000 + INTAKE_LOCK_WAIT_MS);

  it('NG-619: a shared table that opens tenant-owned rows is red, by policy and by read', async () => {
    await asOwner(async (client) => {
      await client.query(
        `INSERT INTO "ConceptTemplate" SELECT (jsonb_populate_record(c, '{"id":"ng619-owned","key":"ng619-owned","tenantId":"ng619-tenant"}')).* FROM "ConceptTemplate" c LIMIT 1`
      );
      try {
        const clean = await verify('--allow-empty');
        expect(clean.out, clean.out.slice(-3000)).toContain('kiracıya ait 1 satır bağlamsız ve yabancı kiracıda 0 döndü');
        expect(clean.status, clean.out.slice(-3000)).toBe(0);

        await client.query('CREATE POLICY ng619_leak ON "ConceptTemplate" FOR SELECT USING (true)');
        const leaked = await verify('--allow-empty');
        expect(leaked.out, leaked.out.slice(-3000)).toContain('ConceptTemplate: paylaşımlı tablo politikası beklenen tenant_or_shared değil');
        expect(leaked.out).toContain('ConceptTemplate: kiracı bağlamı YOKKEN kiracıya ait 1 satır');
        expect(leaked.out).toContain('ConceptTemplate: yabancı kiracı bağlamında kiracıya ait 1 satır');
        expect(leaked.status).toBe(1);
      } finally {
        await client.query('DROP POLICY IF EXISTS ng619_leak ON "ConceptTemplate"');
        await client.query(`DELETE FROM "ConceptTemplate" WHERE id = 'ng619-owned'`);
      }
    });
  }, 180_000 + INTAKE_LOCK_WAIT_MS);

  it('drops the probe role after a partial measurement and after a failed one', async () => {
    const partial = await verifyWithProbeRole();
    expect(partial.out, partial.out.slice(-3000)).toContain('geçici rol rls_verify_probe');
    expect(partial.status).toBe(1);
    // Only this run's own role: other files and leftovers may hold other probe roles at the same time.
    const [partialRole] = probeRoleNamesIn(partial.out);
    expect(partialRole, partial.out.slice(-3000)).toBeDefined();
    expect(await roleExists(admin, partialRole!), `${partialRole} was not dropped`).toBe(false);

    const client = new pg.Client({ connectionString: onDatabase(OWNER_URL!, DB) });
    await client.connect();
    try {
      // NG-529 (ADR-0013) fix. A leak is observable only where a row exists: the read probe skips a table
      // with no tenant row, so with an empty AuditEvent the verdict fell to KISMİ, and on origin/dev it
      // reached "UYGULANMIYOR" only through unrelated permission failures (the measurer lost EXECUTE on
      // enter_system_scope). Seed the demo tenant and one tenant-bound AuditEvent row first; the leak
      // must then be reported on AuditEvent itself. The assertion below is unchanged.
      must(TSX, ['prisma/seed.ts'], { SEED_DEMO: 'true' });
      await client.query(
        `INSERT INTO "AuditEvent" (id, "tenantId", type, "createdAt") SELECT $1, id, 'ng528.leak-probe', now() FROM "Tenant" LIMIT 1`,
        [`ng528-${randomUUID()}`]
      );
      // A read leak on a system_scope table: the behavioural probes must report it.
      await client.query('CREATE POLICY ng528_leak ON "AuditEvent" FOR SELECT USING (true)');
      const failed = await verifyWithProbeRole();
      expect(failed.out, failed.out.slice(-3000)).toContain('KİRACI İZOLASYONU UYGULANMIYOR');
      // Pin the cause: the leak is measured on AuditEvent itself, not an unrelated failure.
      expect(failed.out, failed.out.slice(-3000)).toContain('AuditEvent: kiracı bağlamı YOKKEN');
      expect(failed.out).toContain('geçici rol rls_verify_probe');
      expect(failed.status).toBe(1);
      const [failedRole] = probeRoleNamesIn(failed.out);
      expect(failedRole, failed.out.slice(-3000)).toBeDefined();
      expect(await roleExists(admin, failedRole!), `${failedRole} was not dropped`).toBe(false);
    } finally {
      await client.query('DROP POLICY IF EXISTS ng528_leak ON "AuditEvent"');
      await client.end();
    }
  }, 300_000 + INTAKE_LOCK_WAIT_MS);

  it('C: exits 1 without AiUsageLog, with read rows present, and --allow-empty does not excuse it', async () => {
    must(TSX, ['prisma/seed.ts'], { SEED_DEMO: 'true' });
    const client = new pg.Client({ connectionString: onDatabase(OWNER_URL!, DB) });
    await client.connect();
    try {
      await client.query('DROP TABLE "AiUsageLog" CASCADE');
    } finally {
      await client.end();
    }

    for (const flags of [[], ['--allow-empty']]) {
      const { status, out } = await verify(...flags);

      expect(out, out.slice(-3000)).toMatch(/okuma [1-9]\d* dolu tabloda/);
      expect(out).toContain('yazma ÖLÇÜLMEDİ');
      expect(out).not.toContain('✅');
      expect(status, out.slice(-3000)).toBe(1);
    }
  }, 300_000 + INTAKE_LOCK_WAIT_MS);
});
