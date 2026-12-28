import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { REISSUE_RESTORE_WINDOW_MS } from '@/lib/expert-prereg/server/constants';
import {
  canonicalPolicyClauses,
  forwardMigrationFiles,
  scanMigrations,
  scanPolicylessMigrations,
  stripSqlComments,
} from '../scripts/rls-migrations';
import {
  INTAKE_APPEND_ONLY,
  INTAKE_APPEND_ONLY_POLICIES,
  NULLABLE_TENANT,
  PLATFORM_POLICY,
  READ_ONLY_PURPOSE_POLICIES,
  READ_ONLY_PURPOSE_TABLES,
  READ_ONLY_PURPOSES,
  SYSTEM_SCOPE_POLICY,
  SYSTEM_WIDE,
  policylessSystemWide,
  tenantScopedModels,
} from '../scripts/rls-models';

/**
 * The RLS gates read two files and agree with each other; the risk is that both
 * agree about the wrong thing. `scripts/rls-models.ts` decides what "covered"
 * means, and a table listed in SYSTEM_WIDE is exempt from BOTH gates — so a
 * tenant-carrying table parked there is invisible to the whole apparatus and
 * the gate can never go red for it. That is what happened to
 * `ClaimEvidenceLink` (TASK-MTU6HUB8FUHMG B-1).
 *
 * These are file-level assertions on purpose: they hold with no database, which
 * is exactly when the live gate cannot run and something has to still be true.
 */

const schema = readFileSync(resolve(process.cwd(), 'prisma/schema.prisma'), 'utf8');
const rlsSql = readFileSync(resolve(process.cwd(), 'prisma/rls.sql'), 'utf8');

/** Every `model X { ... }` block in schema.prisma, by name. */
function modelBodies(): Map<string, string> {
  const out = new Map<string, string>();
  const re = /model\s+([A-Za-z0-9_]+)\s*\{([\s\S]*?)^}/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(schema)) !== null) {
    if (m[1] && m[2]) out.set(m[1], m[2]);
  }
  return out;
}

/** The table list of one `FOREACH t IN ARRAY ARRAY[...]` block, by policy name. */
function policyTables(policy: 'tenant_isolation' | 'tenant_or_shared'): string[] {
  const blocks = rlsSql.split('DO $$');
  const block = blocks.find((b) => b.includes(`CREATE POLICY ${policy} ON %I`));
  expect(block, `prisma/rls.sql has no loop creating ${policy}`).toBeDefined();
  const arr = /FOREACH\s+t\s+IN\s+ARRAY\s+ARRAY\[([\s\S]*?)\]\s*LOOP/.exec(block as string);
  expect(arr?.[1], `could not read the table array for ${policy}`).toBeDefined();
  return [...(arr?.[1] ?? '').matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1] as string);
}

describe('RLS model classification (scripts/rls-models.ts)', () => {
  test('no SYSTEM_WIDE table carries a tenantId', () => {
    const offenders = [...modelBodies()]
      .filter(([name, body]) => SYSTEM_WIDE.has(name) && /^\s*tenantId\s+String/m.test(body))
      .map(([name]) => name);

    // A table is SYSTEM_WIDE because it has no tenant — never because listing
    // it there makes the gate quiet.
    expect(offenders).toEqual([]);
  });

  test('every NULLABLE_TENANT table really has an optional tenantId', () => {
    for (const name of NULLABLE_TENANT) {
      const body = modelBodies().get(name);
      expect(body, `${name} is in NULLABLE_TENANT but not in schema.prisma`).toBeDefined();
      expect(
        /^\s*tenantId\s+String\?/m.test(body as string),
        `${name} is in NULLABLE_TENANT but its tenantId is not optional`
      ).toBe(true);
    }
  });

  test('the two sets never claim the same table', () => {
    const both = [...NULLABLE_TENANT].filter((n) => SYSTEM_WIDE.has(n));
    expect(both).toEqual([]);
  });

  test('every strict model is declared in prisma/rls.sql', () => {
    const declared = new Set(policyTables('tenant_isolation'));
    const missing = tenantScopedModels().filter((m) => !declared.has(m));
    expect(missing).toEqual([]);
  });
});

describe('B-1 — ClaimEvidenceLink is tenant data', () => {
  // EvidenceReminder was in this list until TASK-MUXVOWBNIIQKD dropped the
  // unused model; its recipientEmails assertion went with it.
  const tables = ['ClaimEvidenceLink'] as const;

  test.each(tables)('%s has a required tenantId in schema.prisma', (name) => {
    const body = modelBodies().get(name);
    expect(body).toBeDefined();
    // `String` with no `?`: these rows always belong to someone.
    expect(/^\s*tenantId\s+String(?!\?)/m.test(body as string)).toBe(true);
  });

  test.each(tables)('%s is no longer exempt from the gates', (name) => {
    expect(SYSTEM_WIDE.has(name)).toBe(false);
    expect(NULLABLE_TENANT.has(name)).toBe(false);
    expect(tenantScopedModels()).toContain(name);
  });

  test.each(tables)('%s is under strict tenant_isolation in prisma/rls.sql', (name) => {
    expect(policyTables('tenant_isolation')).toContain(name);
    expect(policyTables('tenant_or_shared')).not.toContain(name);
  });
});

describe('AuditEvent — a tenant-less row belongs to no tenant (TASK-MULUJ8O4JH1PF)', () => {
  test('its tenantId is optional in schema.prisma', () => {
    const body = modelBodies().get('AuditEvent') as string;
    expect(/^\s*tenantId\s+String\?/m.test(body)).toBe(true);
  });

  test('it takes strict tenant_isolation, never tenant_or_shared', () => {
    // Under tenant_or_shared (C-2), `"tenantId" IS NULL` opened every
    // tenant-less row — plan admin events, KVKK/GDPR erasure records — to every
    // tenant, and let any tenant insert one. The rows now live behind
    // system_scope, which rls.sql derives for every tenant_isolation table.
    expect(policyTables('tenant_isolation')).toContain('AuditEvent');
    expect(policyTables('tenant_or_shared')).not.toContain('AuditEvent');
  });

  test('rls.sql drops the C-2 policy on already-migrated databases', () => {
    // Permissive policies OR together: a leftover tenant_or_shared would keep
    // the leak open next to the strict policy.
    expect(rlsSql).toMatch(/DROP POLICY IF EXISTS tenant_or_shared ON "AuditEvent";/);
  });

  test('its migration drops tenant_or_shared and restates both remaining policies', () => {
    const sql = stripSqlComments(
      readFileSync(resolve(process.cwd(), 'prisma/migrations/auditevent-null-system-only.sql'), 'utf8')
    );
    expect(sql).toMatch(/DROP POLICY IF EXISTS tenant_or_shared ON "AuditEvent";/);
    expect(sql).toMatch(/ALTER TABLE "AuditEvent" FORCE ROW LEVEL SECURITY;/);
    const canon = canonicalPolicyClauses();
    const norm = sql.replace(/\s+/g, ' ');
    expect(norm).toContain(`CREATE POLICY tenant_isolation ON "AuditEvent" USING (${canon.using}) WITH CHECK (${canon.check});`);
    expect(norm).toMatch(/CREATE POLICY system_scope ON "AuditEvent"/);
  });

  test('its system_scope is never the bare, forgeable GUC test (TASK-MUOGMQK3JAH4Y)', () => {
    // The file runs again on every scripts/apply-migrations.sh. With the bare
    // `app.system_scope = 'on'` predicate it reopened AuditEvent to any role
    // that sets the GUC — fabrika_app included — after each run.
    const sql = stripSqlComments(
      readFileSync(resolve(process.cwd(), 'prisma/migrations/auditevent-null-system-only.sql'), 'utf8')
    ).replace(/\s+/g, ' ');
    expect(sql).toContain(`USING ((SELECT public.system_scope_open('"AuditEvent"'::regclass)))`);
    expect(sql).toContain(`WITH CHECK ((SELECT public.system_scope_open('"AuditEvent"'::regclass)))`);
    expect(sql).not.toMatch(/USING \(current_setting\('app\.system_scope', true\) = 'on'\)/);
    expect(sql).not.toMatch(/WITH CHECK \(current_setting\('app\.system_scope', true\) = 'on'\)/);
  });

  test('Y-1(a): no migration file, .down.sql included, creates a policy on the bare system_scope flag (TASK-MUPCYOCLINGC7)', () => {
    // crw2-fb B-1: drop-marketplace.down.sql recreated system_scope as
    // `current_setting('app.system_scope', true) = 'on'` and the test above
    // only looks at one file. That GUC is USERSET, so fabrika_app could set it
    // and read/write every tenant's rows. A policy that mentions the flag must
    // also gate it: rls.sql's system_scope_open(), or — on a database where
    // rls.sql has not run yet — the owner-only pg_has_role(current_user, …).
    // `ON (\S+)` on purpose: policies built in DO blocks say `ON %I`.
    const root = resolve(process.cwd(), 'prisma/migrations');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir).sort()) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (entry.endsWith('.sql')) files.push(full);
      }
    };
    walk(root);
    expect(files.some((f) => f.endsWith('.down.sql'))).toBe(true);

    const offenders: string[] = [];
    for (const file of files) {
      const sql = stripSqlComments(readFileSync(file, 'utf8'));
      for (const m of sql.matchAll(/CREATE\s+POLICY\s+(\S+)\s+ON\s+(\S+)([\s\S]*?);/gi)) {
        const body = m[3] ?? '';
        if (!/app\.system_scope'/.test(body)) continue;
        if (/system_scope_open\(/.test(body) || /pg_has_role\(\s*current_user\b/.test(body)) continue;
        offenders.push(`${relative(root, file)}: ${m[1]} ON ${m[2]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('it is classified strict, not nullable-shared and not exempt', () => {
    expect(NULLABLE_TENANT.has('AuditEvent')).toBe(false);
    expect(SYSTEM_WIDE.has('AuditEvent')).toBe(false);
    expect(tenantScopedModels()).toContain('AuditEvent');
  });

  /**
   * Three writers still produce a tenant-less AuditEvent row — the erasure
   * request, the erasure itself (docs/DATA_MODEL.md §1) and the data export —
   * and strict isolation refuses that row outside system scope. The audit trail
   * must not be lost, so each tenant-less write is asserted to sit inside
   * withSystemScope rather than on the bare client.
   */
  test.each([
    ['src/actions/user/request-deletion.ts', 'request-deletion.erasureAudit'],
    ['src/lib/jobs/tasks/users-scheduled-deletion.ts', 'erasure-sweep.erasureAudit'],
    ['src/actions/user/export-data.ts', 'gdpr-export.accessAudit'],
  ])('%s writes its tenant-less AuditEvent in system scope (%s)', (file, context) => {
    const src = readFileSync(resolve(process.cwd(), file), 'utf8');
    expect(src).not.toMatch(/\bprisma\.auditEvent\./);
    const call = new RegExp(
      `withSystemScope\\(\\s*'subject-scoped',\\s*'${context.replace(/\./g, '\\.')}',[\\s\\S]{0,120}?tx\\.auditEvent\\.create\\(`
    );
    expect(call.test(src)).toBe(true);
  });

  test('the platform audit page reads through system scope', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/app/[locale]/admin/audit/page.tsx'), 'utf8');
    expect(src).not.toMatch(/\bprisma\.auditEvent\./);
    expect(src).toMatch(/withSystemScope\('platform-admin', 'admin-audit\.list'/);
  });
});

/**
 * CHECK 4b — a migration protects the table it creates (TASK-MTVDSSJTZCY4T).
 *
 * The red/green gate lives in `scripts/check-rls.ts` so `pnpm rls:check` is the
 * command that fails; these tests guard the scanner it calls. A checker that
 * silently stops seeing things is worse than no checker, so the mutation probe
 * that proved it bites is kept here as a test rather than left in a report:
 * a synthetic migration creating an unprotected tenant table must be found.
 */
describe('4b — every migration protects the tenant table it creates', () => {
  test('no forward migration creates a tenant table it leaves unprotected', () => {
    const { findings } = scanMigrations();
    expect(findings.map((f) => `${f.file}:${f.line} ${f.problem}`)).toEqual([]);
  });

  test('the scan actually sees tables — including the three it once missed', () => {
    // A green check that inspects nothing is not a green check.
    const names = scanMigrations().tables.map((t) => t.table);
    expect(names).toContain('Feedback'); // convention A from the start
    expect(names).toContain('Invoice');
    expect(names).toContain('TenantBillingIdentity');
    expect(names).toContain('MeetingBrief'); // the folder-shaped one
    expect(names.length).toBeGreaterThanOrEqual(12);
  });

  test('probe B — a table whose policy is in its own migration is no violation', () => {
    const { tables, findings } = scanMigrations();
    const feedback = tables.find((t) => t.table === 'Feedback');
    expect(feedback?.file).toBe('prisma/migrations/add-feedback.sql');
    expect(findings.filter((f) => f.table === 'Feedback')).toEqual([]);
  });

  test('both migration shapes are read, and no down migration is', () => {
    const files = forwardMigrationFiles();
    expect(files).toContain('prisma/migrations/add-feedback.sql');
    expect(files).toContain('prisma/migrations/add-m9-meeting-schedule/migration.sql');
    expect(files.some((f) => f.endsWith('.down.sql') || f.endsWith('/down.sql'))).toBe(false);
  });

  test('a commented-out CREATE TABLE is not counted as a table', () => {
    // add-lifetime-licence.sql:11 describes its idempotency with the words
    // "CREATE TABLE / INDEX IF NOT EXISTS" inside a comment; a plain grep reads
    // that file as creating two tables.
    const raw = readFileSync(resolve(process.cwd(), 'prisma/migrations/add-lifetime-licence.sql'), 'utf8');
    expect(raw.match(/CREATE TABLE/g)?.length).toBe(2);
    expect(stripSqlComments(raw).match(/CREATE TABLE/g)?.length).toBe(1);
  });

  test('the canonical wording is read from prisma/rls.sql, not copied', () => {
    const canon = canonicalPolicyClauses();
    expect(canon.using).toBe(`"tenantId" = current_setting('app.tenant_id', true)`);
    expect(canon.check).toBe(canon.using);
    expect(rlsSql).toContain(`USING (${canon.using})`);
  });

  test('mutation probe — an unprotected tenant table in a fake migration is caught', () => {
    const root = mkdtempSync(join(tmpdir(), 'rls-4b-'));
    mkdirSync(join(root, 'prisma', 'migrations'), { recursive: true });
    writeFileSync(join(root, 'prisma', 'rls.sql'), rlsSql);
    writeFileSync(
      join(root, 'prisma', 'migrations', 'add-probe.sql'),
      `CREATE TABLE "ProbeSecret" (\n  "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL\n);\n`
    );

    const { findings } = scanMigrations(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.table).toBe('ProbeSecret');
    expect(findings[0]?.problem).toContain('no policy in the same file');

    // …and the same file with the policy stated is clean.
    writeFileSync(
      join(root, 'prisma', 'migrations', 'add-probe.sql'),
      `CREATE TABLE "ProbeSecret" (\n  "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL\n);\n` +
        `ALTER TABLE "ProbeSecret" ENABLE ROW LEVEL SECURITY;\n` +
        `ALTER TABLE "ProbeSecret" FORCE ROW LEVEL SECURITY;\n` +
        `CREATE POLICY tenant_isolation ON "ProbeSecret"\n` +
        `  USING ("tenantId" = current_setting('app.tenant_id', true))\n` +
        `  WITH CHECK ("tenantId" = current_setting('app.tenant_id', true));\n`
    );
    expect(scanMigrations(root).findings).toEqual([]);

    rmSync(root, { recursive: true, force: true });
  });
});

describe('SYSTEM_SCOPE_POLICY — tenant-less tables reachable only inside withSystemScope (FO-45, FO-50)', () => {
  test('each one is SYSTEM_WIDE and gets the system_scope policy, gated by system_scope_open, in prisma/rls.sql', () => {
    expect([...SYSTEM_SCOPE_POLICY].sort()).toEqual(['ContactBlock', 'CookieConsentRecord', 'ExpertFounderCounter', 'ExpertPreRegAttempt', 'ExpertPreRegistration', 'ProvinceLeadRoute', 'PublicLead', 'RegionalProgram', 'RegionalProgramProvince']);
    for (const t of SYSTEM_SCOPE_POLICY) {
      expect(SYSTEM_WIDE.has(t)).toBe(true);
      expect(rlsSql).toContain(`ALTER TABLE public."${t}" ENABLE ROW LEVEL SECURITY;`);
      expect(rlsSql).toContain(`CREATE POLICY system_scope ON public."${t}"`);
      expect(rlsSql).toContain(`USING ((SELECT public.system_scope_open('"${t}"'::regclass)))`);
      expect(rlsSql).toContain(`WITH CHECK ((SELECT public.system_scope_open('"${t}"'::regclass)))`);
    }
  });
});

describe('INTAKE_APPEND_ONLY — the anonymous intake tables are append-only for the intake purposes (NG-243)', () => {
  /** rls.sql's NG-243 DO block, verbatim. */
  const ng243Block = (): string => {
    const start = rlsSql.indexOf('-- NG-243 (NG-9 review Ö-1)');
    expect(start, 'prisma/rls.sql: NG-243 block not found').toBeGreaterThan(-1);
    const doAt = rlsSql.indexOf('DO $$', start);
    return rlsSql.slice(doAt, rlsSql.indexOf('END $$;', doAt) + 'END $$;'.length);
  };

  test('the set is the four tables the anonymous forms write, each a SYSTEM_SCOPE_POLICY table', () => {
    expect([...INTAKE_APPEND_ONLY].sort()).toEqual(['CookieConsentRecord', 'ExpertPreRegAttempt', 'ExpertPreRegistration', 'PublicLead']);
    for (const t of INTAKE_APPEND_ONLY) expect(SYSTEM_SCOPE_POLICY.has(t), t).toBe(true);
    expect(INTAKE_APPEND_ONLY_POLICIES).toEqual([
      { policy: 'intake_no_update', cmd: 'UPDATE' },
      { policy: 'intake_no_delete', cmd: 'DELETE' },
    ]);
  });

  test('rls.sql creates each policy RESTRICTIVE, for its one command, on exactly those tables', () => {
    const block = ng243Block();
    const created = [...block.matchAll(/CREATE POLICY (\w+) ON public\."(\w+)" AS (\w+) FOR (\w+)/g)].map((m) => `${m[2]}.${m[1]} ${m[3]} ${m[4]}`);
    const expected = [...INTAKE_APPEND_ONLY].flatMap((t) => INTAKE_APPEND_ONLY_POLICIES.map(({ policy, cmd }) => `${t}.${policy} RESTRICTIVE ${cmd}`));
    expect(created.sort()).toEqual(expected.sort());
    // Every expression names both intake purposes, once each, and nothing else: no state exception
    // on any table (NG-392 removed ExpertPreRegistration's pending one). Every UPDATE policy's WITH
    // CHECK is true: the USING already refuses every row under the intake purposes.
    expect([...block.matchAll(/NOT IN \('public-intake', 'cookie-consent'\)/g)]).toHaveLength(expected.length);
    expect([...block.matchAll(/WITH CHECK \(true\)/g)]).toHaveLength(INTAKE_APPEND_ONLY.size);
    expect(block, 'NG-392: no state exception in the intake policies').not.toMatch(/status\s*=|emailVerifiedAt/);
  });

  test('the migration carries the same block, byte for byte (NG-392: expert-prereg-token-writes.sql, last in apply-order)', () => {
    const migration = readFileSync(resolve(process.cwd(), 'prisma/migrations/expert-prereg-token-writes.sql'), 'utf8');
    expect(migration).toContain(ng243Block());
    const order = readFileSync(resolve(process.cwd(), 'prisma/migrations/apply-order.txt'), 'utf8')
      .split('\n')
      .map((l) => l.trim());
    // The later file wins: it must run after intake-append-only.sql, which still creates the NG-243 version.
    expect(order).toContain('intake-append-only.sql');
    expect(order.indexOf('expert-prereg-token-writes.sql')).toBeGreaterThan(order.indexOf('intake-append-only.sql'));
  });

  test('NG-392: the pending row is written only through the three token-bound DEFINER functions', () => {
    const migration = readFileSync(resolve(process.cwd(), 'prisma/migrations/expert-prereg-token-writes.sql'), 'utf8');
    for (const fn of ['expert_prereg_verify', 'expert_prereg_reissue', 'expert_prereg_rollback', 'expert_prereg_settle']) {
      const at = migration.indexOf(`CREATE OR REPLACE FUNCTION public.${fn}(`);
      expect(at, fn).toBeGreaterThan(-1);
      const body = migration.slice(at, migration.indexOf('$fn$;', at));
      expect(body, fn).toContain('SECURITY DEFINER');
      expect(body, fn).toContain('SET search_path = public, pg_temp');
      expect(body, fn).toContain(`"status" = 'pending'`);
      expect(body, fn).toContain(`"emailVerifiedAt" IS NULL`);
      // sec-gnd K2-1 (PR #468): nothing is touched outside a sealed 'public-intake' scope, checked before any write.
      const guard = body.indexOf(`AND public.system_scope_sealed()) THEN\n    RETURN 0;`);
      expect(guard, `${fn}: scope guard`).toBeGreaterThan(-1);
      expect(body.slice(0, guard), fn).toContain(`coalesce(current_setting('app.system_scope_purpose', true), '') = 'public-intake'`);
      expect(guard, `${fn}: guard before the write`).toBeLessThan(Math.max(body.indexOf('UPDATE "ExpertPreRegistration"'), body.indexOf('DELETE FROM "ExpertPreRegistration"')));
    }
    expect(migration).toContain("EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f)");
    const down = readFileSync(resolve(process.cwd(), 'prisma/migrations/expert-prereg-token-writes.down.sql'), 'utf8');
    expect(down.startsWith('-- Run with scripts/apply-migrations.sh --down')).toBe(true);
    expect(down).toContain('\\ir ../migration-down-guard.sql');
    // NG-407 (K2-1): every signature the up file grants EXECUTE on must be dropped by the down file, by the same signature.
    // A name-only check passed when the current verify DROP line was replaced by a settle line (same name, other signature).
    const normalizeSig = (s: string): string => s.replace(/\s+/g, '');
    const grantedSigs = (() => {
      const start = migration.indexOf('FOREACH f IN ARRAY ARRAY[');
      const list = migration.slice(start, migration.indexOf('] LOOP', start));
      return [...list.matchAll(/'(public\.[^']+)'/g)].map((m) => normalizeSig(m[1]!));
    })();
    expect(grantedSigs, 'the GRANT loop lists the four token-bound functions').toHaveLength(4);
    const droppedSigs = [...down.matchAll(/DROP FUNCTION IF EXISTS (public\.[^;]+);/g)].map((m) => normalizeSig(m[1]!));
    for (const sig of grantedSigs) expect(droppedSigs, `down file must DROP ${sig}`).toContain(sig);
    // NG-407 (K3-b): settle is granted like the other three, and a restore is bound to the 10-minute window.
    // The SQL window and the TS window (REISSUE_RESTORE_WINDOW_MS, which the nightly sweep uses) must be the same value.
    expect(migration).toContain("'public.expert_prereg_settle(text, text)'] LOOP");
    const rollbackBody = migration.slice(migration.indexOf('CREATE OR REPLACE FUNCTION public.expert_prereg_rollback('), migration.indexOf('CREATE OR REPLACE FUNCTION public.expert_prereg_settle('));
    expect(rollbackBody).toContain(`AND "lastSubmittedAt" > v_now - interval '${REISSUE_RESTORE_WINDOW_MS / 60_000} minutes';`);
    // register.ts settles after a successful mail of a re-issue.
    expect(readFileSync(resolve(process.cwd(), 'src/lib/expert-prereg/server/register.ts'), 'utf8')).toMatch(/if \(reissued\) \{\s+await withSystemScopeOn\(db, 'public-intake', 'expert-prereg\.settle', \(tx\) => settleByToken\(/);
    // verify.ts and register.ts no longer update or delete the row through Prisma.
    for (const f of ['src/lib/expert-prereg/server/verify.ts', 'src/lib/expert-prereg/server/register.ts']) {
      const src = readFileSync(resolve(process.cwd(), f), 'utf8');
      expect(src, f).not.toMatch(/expertPreRegistration\.(update|delete|updateMany|deleteMany|upsert)\(/);
    }
  });

  test('the NG-183 cleanup keeps exactly these RESTRICTIVE names on exactly these tables', () => {
    // (the NG-243 clause; the NG-407 read-only clause is pinned in the READ_ONLY_PURPOSE block below)
    const start = rlsSql.indexOf('-- NG-183 (NG-175 review Düşük-1)');
    const doAt = rlsSql.indexOf('DO $$', start);
    const block = rlsSql.slice(doAt, rlsSql.indexOf('END $$;', doAt));
    const keep = /AND NOT \(p\.permissive = 'RESTRICTIVE'\s+AND p\.policyname IN \(([^)]*)\)\s+AND p\.tablename IN \(([^)]*)\)\)/.exec(block);
    expect(keep, 'NG-183 block: the NG-243 exception is missing or reworded').not.toBeNull();
    const names = (s: string) => [...s.matchAll(/'(\w+)'/g)].map((m) => m[1]).sort();
    expect(names(keep![1]!)).toEqual(INTAKE_APPEND_ONLY_POLICIES.map((p) => p.policy).sort());
    expect(names(keep![2]!)).toEqual([...INTAKE_APPEND_ONLY].sort());
  });
});

describe('READ_ONLY_PURPOSE_TABLES — the read-only purposes may not write ExpertPreRegistration (NG-407, sec-gnd NG-398 K3-d)', () => {
  const block = (sql: string): string => {
    const start = sql.indexOf('-- NG-407 (sec-gnd NG-398 K3-d)');
    expect(start, 'NG-407 block not found').toBeGreaterThan(-1);
    const doAt = sql.indexOf('DO $$', start);
    return sql.slice(doAt, sql.indexOf('END $$;', doAt) + 'END $$;'.length);
  };

  test('the set: ExpertPreRegistration, the two read-only purposes, three RESTRICTIVE policies', () => {
    expect([...READ_ONLY_PURPOSE_TABLES]).toEqual(['ExpertPreRegistration']);
    for (const t of READ_ONLY_PURPOSE_TABLES) expect(SYSTEM_SCOPE_POLICY.has(t), t).toBe(true);
    expect(READ_ONLY_PURPOSES).toEqual(['platform-admin', 'platform-aggregate']);
    expect(READ_ONLY_PURPOSE_POLICIES.map((p) => `${p.policy} ${p.cmd}`)).toEqual([
      'read_only_no_insert INSERT',
      'read_only_no_update UPDATE',
      'read_only_no_delete DELETE',
    ]);
  });

  test('rls.sql creates each policy RESTRICTIVE, for its one command, naming exactly the two purposes', () => {
    const b = block(rlsSql);
    const created = [...b.matchAll(/CREATE POLICY (\w+) ON public\."(\w+)" AS (\w+) FOR (\w+)/g)].map((m) => `${m[2]}.${m[1]} ${m[3]} ${m[4]}`);
    const expected = [...READ_ONLY_PURPOSE_TABLES].flatMap((t) => READ_ONLY_PURPOSE_POLICIES.map(({ policy, cmd }) => `${t}.${policy} RESTRICTIVE ${cmd}`));
    expect(created.sort()).toEqual(expected.sort());
    expect([...b.matchAll(/NOT IN \('platform-admin', 'platform-aggregate'\)/g)]).toHaveLength(expected.length);
    // INSERT carries only WITH CHECK, UPDATE's WITH CHECK is true (its USING already refuses every row).
    expect(b).toMatch(/FOR INSERT\s+WITH CHECK \(\(SELECT coalesce/);
    expect([...b.matchAll(/WITH CHECK \(true\)/g)]).toHaveLength(1);
    // Never a purpose that writes the table: the form, the retention job.
    expect(b).not.toMatch(/'public-intake'|'cross-tenant-job'/);
  });

  test('the migration carries the same block, byte for byte, after intake-append-only.sql; its down drops the three', () => {
    const migration = readFileSync(resolve(process.cwd(), 'prisma/migrations/expert-prereg-read-only-purposes.sql'), 'utf8');
    expect(migration).toContain(block(rlsSql));
    const order = readFileSync(resolve(process.cwd(), 'prisma/migrations/apply-order.txt'), 'utf8')
      .split('\n')
      .map((l) => l.trim());
    expect(order.indexOf('expert-prereg-read-only-purposes.sql')).toBeGreaterThan(order.indexOf('intake-append-only.sql'));
    const down = readFileSync(resolve(process.cwd(), 'prisma/migrations/expert-prereg-read-only-purposes.down.sql'), 'utf8');
    expect(down.startsWith('-- Run with scripts/apply-migrations.sh --down')).toBe(true);
    expect(down).toContain('\\ir ../migration-down-guard.sql');
    for (const { policy } of READ_ONLY_PURPOSE_POLICIES) expect(down).toContain(`DROP POLICY IF EXISTS ${policy} ON public."ExpertPreRegistration";`);
  });

  test('the NG-183 cleanup keeps exactly these names, RESTRICTIVE, on exactly these tables', () => {
    const start = rlsSql.indexOf('-- NG-183 (NG-175 review Düşük-1)');
    const doAt = rlsSql.indexOf('DO $$', start);
    const b = rlsSql.slice(doAt, rlsSql.indexOf('END $$;', doAt));
    const keeps = [...b.matchAll(/AND NOT \(p\.permissive = 'RESTRICTIVE'\s+AND p\.policyname IN \(([^)]*)\)\s+AND p\.tablename IN \(([^)]*)\)\)/g)];
    expect(keeps).toHaveLength(2);
    const names = (s: string) => [...s.matchAll(/'(\w+)'/g)].map((m) => m[1]).sort();
    expect(names(keeps[1]![1]!)).toEqual(READ_ONLY_PURPOSE_POLICIES.map((p) => p.policy).sort());
    expect(names(keeps[1]![2]!)).toEqual([...READ_ONLY_PURPOSE_TABLES].sort());
  });

  test('no application code writes ExpertPreRegistration under platform-admin or platform-aggregate', () => {
    for (const f of ['src/lib/expert-prereg/server/admin.ts', 'src/lib/expert-prereg/server/seats.ts']) {
      const src = readFileSync(resolve(process.cwd(), f), 'utf8');
      expect(src, f).not.toMatch(/expertPreRegistration\.(create|createMany|update|updateMany|delete|deleteMany|upsert)\(/);
    }
  });
});

describe('BlogPost — platform content, classified as SYSTEM_WIDE on purpose (AKTAR-MURBCJ0A-1)', () => {
  // A blog post is shown to anonymous visitors and written only by platform
  // admins (/admin/blog, requirePlatformAdmin). It belongs to no tenant, so the
  // exemption is honest only while the model carries no tenant column at all.
  test('the model exists and carries no tenantId', () => {
    const body = modelBodies().get('BlogPost');
    expect(body, 'BlogPost is missing from schema.prisma').toBeDefined();
    expect(/^\s*tenantId\s/m.test(body as string)).toBe(false);
  });

  test('it is listed in SYSTEM_WIDE, not NULLABLE_TENANT, and no policy names it', () => {
    expect(SYSTEM_WIDE.has('BlogPost')).toBe(true);
    expect(NULLABLE_TENANT.has('BlogPost')).toBe(false);
    expect(tenantScopedModels()).not.toContain('BlogPost');
    expect(policyTables('tenant_isolation')).not.toContain('BlogPost');
    expect(policyTables('tenant_or_shared')).not.toContain('BlogPost');
  });

  test('its migration states why it has no RLS, and DISABLEs it against Supabase ensure_rls', () => {
    const sql = readFileSync(resolve(process.cwd(), 'prisma/migrations/add-blog-post.sql'), 'utf8');
    expect(sql).toMatch(/RLS: none, on purpose/);
    const code = stripSqlComments(sql);
    // TASK-MUWDA86A7U4LK: live turned RLS on for this table with no policy, and
    // fabrika_app read nothing. The explicit DISABLE is the fix, not a leak.
    expect(code).toMatch(/ALTER TABLE "BlogPost" DISABLE ROW LEVEL SECURITY;/);
    expect(code).not.toMatch(/ENABLE ROW LEVEL SECURITY|FORCE ROW LEVEL SECURITY|CREATE POLICY/i);
  });
});

/**
 * TASK-MUWDA86A7U4LK — Supabase's `ensure_rls` event trigger ENABLEs row level
 * security on every table created in public. On a table designed policy-less
 * that is deny-all for fabrika_app (BlogPost, live, 06.10.2026). Three places
 * hold the answer — the DISABLE line in each migration (CHECK 4c), the DISABLE
 * loop in prisma/rls.sql, and policylessSystemWide() — and these tests keep
 * them one list.
 */
describe('Supabase ensure_rls — policy-less tables are DISABLEd explicitly (TASK-MUWDA86A7U4LK)', () => {
  /** The table array of the rls.sql loop whose body matches `marker`. */
  function loopTables(marker: RegExp): string[] {
    const block = rlsSql.split('DO $$').find((b) => marker.test(b));
    expect(block, `prisma/rls.sql has no loop matching ${marker}`).toBeDefined();
    const arr = /FOREACH\s+t\s+IN\s+ARRAY\s+ARRAY\[([\s\S]*?)\]\s*LOOP/.exec(block as string);
    return [...(arr?.[1] ?? '').matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1] as string).sort();
  }

  test('every model without a tenantId is classified: SYSTEM_WIDE or a platform-policy table', () => {
    // Programme sat in neither and would have been locked by the trigger
    // without any list naming it.
    const unclassified = [...modelBodies()]
      .filter(([, body]) => !/^\s*tenantId\s+String/m.test(body))
      .map(([name]) => name)
      .filter((name) => !SYSTEM_WIDE.has(name) && !PLATFORM_POLICY.has(name));
    expect(unclassified).toEqual([]);
  });

  test('PLATFORM_POLICY is exactly the platform_read loop of prisma/rls.sql', () => {
    expect(loopTables(/CREATE POLICY platform_read ON %I/)).toEqual([...PLATFORM_POLICY].sort());
  });

  test('the DISABLE loop in prisma/rls.sql is exactly policylessSystemWide()', () => {
    const disabled = loopTables(/DISABLE ROW LEVEL SECURITY/);
    expect(disabled).toEqual(policylessSystemWide());
    expect(disabled).toContain('BlogPost');
    expect(disabled).toContain('Tenant');
    expect(disabled).not.toContain('Plan');
  });

  test('the DISABLE loop only touches a table whose RLS is on (no lock, no ownership on a healthy DB)', () => {
    const block = rlsSql.split('DO $$').find((b) => /DISABLE ROW LEVEL SECURITY/.test(b)) as string;
    expect(block).toMatch(/to_regclass\(format\('public\.%I', t\)\) AND relrowsecurity/);
    // The guard reads public.<T>; the ALTER must hit the same table, not whatever search_path resolves first.
    expect(block).toMatch(/ALTER TABLE public\.%I DISABLE ROW LEVEL SECURITY/);
  });

  test('CHECK 4c: no forward migration leaves a policy-less table to the trigger', () => {
    const { tables, findings } = scanPolicylessMigrations();
    expect(findings.map((f) => `${f.file}:${f.line} ${f.problem}`)).toEqual([]);
    // A green check that inspects nothing is not a green check.
    expect(tables.map((t) => t.table).sort()).toEqual([
      'BlogPost',
      // NG-47: prisma/migrations/add-call-document-and-ai-summary.sql (RLS DISABLEd in the same file)
      'CallDocument',
      'ExpertPreRegistration',
      // FO-58: prisma/migrations/add-partner-search.sql
      'PartnerProfileSnapshot',
      'PartnerSearchAnnouncement',
      'PartnerSearchIngestionRun',
      'PartnerSearchTopicStat',
      // FO-389: prisma/migrations/add-pic-lookup-budget.sql (RLS DISABLEd in the same file)
      'PicLookupBudget',
      // FO-60: prisma/migrations/add-platform-setting.sql (RLS DISABLEd in the same file)
      'PlatformSetting',
      'PublicLead',
      // NG-543: prisma/migrations/add-rate-limit-window.sql (RLS DISABLEd in the same file)
      'RateLimitWindow',
      'UnmatchedOrganization',
    ]);
  });

  test('CHECK 4c mutation probe — missing DISABLE and ENABLE-without-policy are caught', () => {
    const root = mkdtempSync(join(tmpdir(), 'rls-4c-'));
    mkdirSync(join(root, 'prisma', 'migrations'), { recursive: true });
    writeFileSync(join(root, 'prisma', 'rls.sql'), rlsSql);
    const file = join(root, 'prisma', 'migrations', 'add-probe.sql');
    const create = `CREATE TABLE IF NOT EXISTS "ProbeCatalogue" (\n  "id" TEXT NOT NULL\n);\n`;
    try {
      writeFileSync(file, create);
      let { findings } = scanPolicylessMigrations(root);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.table).toBe('ProbeCatalogue');
      expect(findings[0]?.problem).toContain('DISABLE ROW LEVEL SECURITY');

      writeFileSync(file, create + `ALTER TABLE "ProbeCatalogue" ENABLE ROW LEVEL SECURITY;\n`);
      ({ findings } = scanPolicylessMigrations(root));
      expect(findings[0]?.problem).toContain('deny-all');

      writeFileSync(file, create + `ALTER TABLE "ProbeCatalogue" DISABLE ROW LEVEL SECURITY;\n`);
      expect(scanPolicylessMigrations(root).findings).toEqual([]);

      // A tenant table is CHECK 4b's business, never 4c's.
      writeFileSync(file, `CREATE TABLE "ProbeTenant" ("id" TEXT NOT NULL, "tenantId" TEXT NOT NULL);\n`);
      expect(scanPolicylessMigrations(root).tables).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the apply-migrations postflight checks deny-all tables for every role, before the exempt return', () => {
    const sh = readFileSync(resolve(process.cwd(), 'scripts/apply-migrations.sh'), 'utf8');
    const post = sh.slice(sh.indexOf('postflight() {'));
    const deny = post.indexOf('AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)');
    expect(deny).toBeGreaterThan(-1);
    // A superuser runs the chain in CI; the check is about fabrika_app, so it
    // must not sit behind `[ "$exempt" = t ] && return 0`.
    expect(deny).toBeLessThan(post.indexOf('[ "$exempt" = t ] && return 0'));
    expect(post).toMatch(/a\.attname = 'tenantId'/);
  });

  test('CI installs the live trigger before db push and runs db:rls before the migrations', () => {
    const ci = readFileSync(resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
    const ciStep = ci.slice(ci.indexOf('- name: Prepare database'), ci.indexOf('- name: Verify RLS policies'));
    // TASK-MVBFDSUSE5QCY: the step calls `pnpm db:setup`; the order lives in
    // scripts/db-setup.sh (its commands, not its header comment).
    expect(ciStep).toContain('pnpm db:setup\n');
    // The second run is the idempotency check; a single call would pass the line above.
    expect(ciStep).toMatch(/pnpm db:setup\n\s*pnpm db:setup\n/);
    const sh = readFileSync(resolve(process.cwd(), 'scripts/db-setup.sh'), 'utf8');
    const step = sh.slice(sh.indexOf('set -euo pipefail'));
    const at = (needle: string) => {
      const i = step.indexOf(needle);
      expect(i, `"${needle}" is missing from scripts/db-setup.sh`).toBeGreaterThan(-1);
      return i;
    };
    // The command, not the header comment: a `prisma db push` mention in a comment must not satisfy this.
    expect(at('.github/ci/supabase-ensure-rls.sql')).toBeLessThan(at('pnpm exec prisma db push\n'));
    expect(at('pnpm db:rls\n')).toBeLessThan(at('scripts/apply-migrations.sh'));
    const trig = readFileSync(resolve(process.cwd(), '.github/ci/supabase-ensure-rls.sql'), 'utf8');
    expect(trig).toContain("EXECUTE format('alter table if exists %s enable row level security', cmd.object_identity);");
    expect(trig).toMatch(/CREATE EVENT TRIGGER ensure_rls ON ddl_command_end EXECUTE FUNCTION public\.rls_auto_enable\(\);/);
    // NG-154: the CI copy must not leave rls_auto_enable() callable through the Data API.
    expect(trig).toContain('REVOKE ALL ON FUNCTION public.rls_auto_enable() FROM PUBLIC;');
    expect(trig).toMatch(/rolname IN \('anon', 'authenticated'\)[\s\S]*REVOKE ALL ON FUNCTION public\.rls_auto_enable\(\) FROM %I/);
    expect(trig.indexOf('FROM PUBLIC;')).toBeGreaterThan(trig.indexOf('CREATE OR REPLACE FUNCTION public.rls_auto_enable()'));
    expect(trig.indexOf('FROM PUBLIC;')).toBeLessThan(trig.indexOf('CREATE EVENT TRIGGER ensure_rls'));
  });
});
