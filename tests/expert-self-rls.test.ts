import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

/**
 * NG-432 — the static half of expert_self: the migration carries rls.sql's block byte for byte,
 * the rollback drops exactly the three policies, withTenantOn sets app.user_id, and every path that
 * serves an EXPERT names its user (without it the database cannot narrow: '' means "no user").
 * The behaviour is measured in tests/expert-self-rls.live.test.ts.
 */

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8');
const rlsSql = read('prisma/rls.sql');

function block(sql: string): string {
  const start = sql.indexOf('-- NG-432 (S2 of NG-61 decision 4): expert_self.');
  expect(start, 'NG-432 block not found').toBeGreaterThan(-1);
  const end = sql.indexOf('END $$;', start);
  return sql.slice(start, end + 'END $$;'.length);
}

describe('expert_self policies (NG-432)', () => {
  test('rls.sql creates three RESTRICTIVE FOR ALL policies, on exactly these tables', () => {
    const b = block(rlsSql);
    const created = [...b.matchAll(/CREATE POLICY (\w+) ON public\."(\w+)" AS (\w+) FOR (\w+)/g)].map((m) => `${m[2]}.${m[1]} ${m[3]} ${m[4]}`);
    expect(created).toEqual([
      'ExpertAssignment.expert_self RESTRICTIVE ALL',
      'Opportunity.expert_self RESTRICTIVE ALL',
      'Proposal.expert_self RESTRICTIVE ALL',
    ]);
    // The expert test is the same each time, and only an EXPERT membership switches it on.
    expect([...b.matchAll(/AND m\.role = 'EXPERT'\)\)/g)]).toHaveLength(4);
    expect([...b.matchAll(/nullif\(current_setting\('app\.user_id', true\), ''\)/g)]).toHaveLength(4);
    // A seat counts only while it is live.
    expect([...b.matchAll(/AND ea\."revokedAt" IS NULL\)\)/g)]).toHaveLength(2);
    expect(b).not.toMatch(/PERMISSIVE/);
  });

  test('the migration carries the same block, byte for byte, after add-expert-assignment.sql', () => {
    expect(read('prisma/migrations/add-expert-self-rls.sql')).toContain(block(rlsSql));
    const order = read('prisma/migrations/apply-order.txt').split('\n').map((l) => l.trim());
    expect(order.indexOf('add-expert-self-rls.sql')).toBe(order.indexOf('add-expert-assignment.sql') + 1);
  });

  test('the rollback runs only through --down and drops exactly the three policies', () => {
    const down = read('prisma/migrations/add-expert-self-rls.down.sql');
    expect(down.startsWith('-- Run with scripts/apply-migrations.sh --down')).toBe(true);
    expect(down).toContain('\\ir ../migration-down-guard.sql');
    const drops = [...down.matchAll(/^DROP POLICY IF EXISTS (\w+) ON public\."(\w+)";$/gm)].map((m) => `${m[2]}.${m[1]}`);
    expect(drops).toEqual(['ExpertAssignment.expert_self', 'Opportunity.expert_self', 'Proposal.expert_self']);
    expect(down).not.toMatch(/DROP TABLE|DELETE FROM|TRUNCATE/);
  });

  test('withTenantOn sets app.user_id in the same statement as app.tenant_id, tenant first', () => {
    expect(read('src/lib/db.ts')).toContain(
      "SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userScope}, true)"
    );
  });
});

describe('every path that serves an EXPERT names its user', () => {
  const EXPERT_FILES = [
    'src/app/[locale]/(app)/[workspace]/uzman/atamalar/page.tsx',
    'src/app/[locale]/(app)/[workspace]/uzman/cagri/[id]/page.tsx',
    'src/app/[locale]/(app)/[workspace]/uzman/cagri/[id]/actions.ts',
    'src/app/[locale]/(app)/[workspace]/opportunities/[id]/evaluations/panel/page.tsx',
  ];

  /** The full argument list of each `withTenant(` / `withTenant<...>(` call in `src`. */
  function withTenantCalls(src: string): string[] {
    const out: string[] = [];
    const re = /\bwithTenant\s*(?:<[^()]*?>)?\s*\(/g;
    for (let m = re.exec(src); m; m = re.exec(src)) {
      let depth = 1;
      let i = m.index + m[0].length;
      for (; i < src.length && depth > 0; i++) {
        if (src[i] === '(') depth++;
        else if (src[i] === ')') depth--;
      }
      out.push(src.slice(m.index, i));
    }
    return out;
  }

  test.each(EXPERT_FILES)('%s: every withTenant call passes { userId }', (file) => {
    const calls = withTenantCalls(read(file));
    expect(calls.length, 'no withTenant call found').toBeGreaterThan(0);
    for (const call of calls) expect(call, call.slice(0, 80)).toMatch(/\{\s*userId(?::\s*scope\.userId)?\s*\}\s*\)$/);
  });

  test('m6 saveEvaluation (the expert scoring path) passes { userId }', () => {
    const src = read('src/modules/m6/server/actions.ts');
    const fn = src.slice(src.indexOf('export async function saveEvaluation'), src.indexOf('export async function listPanelScores'));
    const calls = withTenantCalls(fn);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/\{ userId \}\)$/);
  });
});
