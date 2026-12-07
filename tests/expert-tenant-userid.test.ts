import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, test } from 'vitest';

/**
 * NG-446 (CRW NG-432 Öneri 1) — every expert path names the signed-in user to the
 * transaction: `withTenant(tenantId, cb, { userId })` (or `withTenantOn(client,
 * tenantId, cb, { userId })`).
 *
 * `app.user_id` is what switches the expert_self RLS policies on (prisma/rls.sql).
 * An omitted `userId` leaves `app.user_id` = '' and the database narrows nothing;
 * only the application checks (`isAssigned`, `passesExpertOpportunityGate`) remain.
 * Nothing else would notice, so this test does.
 *
 * Fail-closed, on purpose:
 *   • a call whose options argument is missing, not an object literal (`opts`),
 *     contains a spread (`...opts`), or has no `userId` property is a violation;
 *   • `userId: undefined` / `userId: null` / `userId: ''` count as missing;
 *   • the scope must contain at least one withTenant call, so a moved directory
 *     cannot make the test pass by scanning nothing.
 *
 * The check is an AST walk (the `typescript` compiler already in devDependencies),
 * not a regex: calls inside comments and string literals are not calls and are
 * ignored. False positives: none known; a legitimate spread or a pass-through
 * options variable needs a rewrite to the literal `{ userId }` form, not an exemption.
 */

const REPO_ROOT = path.resolve(__dirname, '..');

/** Index of the options argument per tenant-scoped helper. */
const OPTIONS_INDEX: Record<string, number> = { withTenant: 2, withTenantOn: 3 };

export type UserIdViolation = { line: number; reason: string };

/**
 * Local names bound to a tenant-scoped helper by `import { withTenant as wt }`.
 * Without this an aliased call is invisible to the scan (fail-open).
 */
function tenantImportAliases(sf: ts.SourceFile): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st)) continue;
    const named = st.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    for (const el of named.elements) {
      const imported = (el.propertyName ?? el.name).text;
      if (Object.prototype.hasOwnProperty.call(OPTIONS_INDEX, imported)) {
        aliases.set(el.name.text, imported);
      }
    }
  }
  return aliases;
}

function calleeName(expr: ts.Expression, aliases: Map<string, string>): string | undefined {
  if (ts.isIdentifier(expr)) return aliases.get(expr.text) ?? expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return undefined;
}

/** Strips `as T`, `<T>x`, `x!` and parentheses so `null as any` is judged as `null`. */
function unwrapExpression(expr: ts.Expression): ts.Expression {
  let e = expr;
  while (
    ts.isAsExpression(e) ||
    ts.isTypeAssertionExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isParenthesizedExpression(e)
  ) {
    e = e.expression;
  }
  return e;
}

function propertyName(p: ts.ObjectLiteralElementLike): string | undefined {
  if (ts.isSpreadAssignment(p)) return undefined;
  const n = p.name;
  if (n && (ts.isIdentifier(n) || ts.isStringLiteral(n))) return n.text;
  return undefined;
}

function optionsProblem(call: ts.CallExpression, index: number, sf: ts.SourceFile): string | undefined {
  const opts = call.arguments[index];
  if (!opts) return 'options argument missing; expected { userId }';
  if (!ts.isObjectLiteralExpression(opts)) {
    return `options is not an object literal (\`${opts.getText(sf)}\`); cannot prove userId`;
  }
  for (const p of opts.properties) {
    if (ts.isSpreadAssignment(p)) return 'spread in options hides whether userId is set';
    if (propertyName(p) !== 'userId') continue;
    const raw = ts.isPropertyAssignment(p) ? p.initializer : p.name;
    const value = unwrapExpression(raw as ts.Expression);
    if (value.kind === ts.SyntaxKind.NullKeyword) return 'userId is null';
    if (ts.isVoidExpression(value)) return 'userId is void (evaluates to undefined)';
    if (ts.isIdentifier(value) && value.text === 'undefined') return 'userId is undefined';
    if (ts.isStringLiteral(value) && value.text.trim() === '') return "userId is ''";
    return undefined;
  }
  return 'options object has no userId property';
}

/** Scans one source file. `calls` counts every tenant-scoped call found. */
export function userIdViolations(
  fileName: string,
  source: string
): { calls: number; violations: UserIdViolation[] } {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const result = { calls: 0, violations: [] as UserIdViolation[] };
  const aliases = tenantImportAliases(sf);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression, aliases);
      if (name !== undefined && Object.prototype.hasOwnProperty.call(OPTIONS_INDEX, name)) {
        result.calls += 1;
        const index = OPTIONS_INDEX[name] ?? -1;
        const reason = optionsProblem(node, index, sf);
        if (reason) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          result.violations.push({ line, reason: `${name}(…): ${reason}` });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return result;
}

/** Expert paths: any `uzman/` directory under src/app, and src/lib/expert-assignment. */
function expertScopeFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (/\.tsx?$/.test(entry.name)) out.push(abs);
    }
  };
  walk(path.join(REPO_ROOT, 'src'));
  return out
    .map((abs) => path.relative(REPO_ROOT, abs).split(path.sep).join('/'))
    .filter(
      (rel) =>
        /^src\/app\/.*\/uzman\//.test(rel) || rel.startsWith('src/lib/expert-assignment/')
    )
    .sort();
}

describe('expert tenant scope names the user (NG-446)', () => {
  test('a withTenant call with { userId } passes', () => {
    const src = `
      withTenant(scope.tenantId, (tx) => tx.call.findMany(), { userId: scope.userId });
      withTenant(t, cb, { userId });
      withTenant(t, cb, { maxWait: 1, userId: u });
      withTenantOn(client, t, cb, { userId: u, timeout: 9 });
    `;
    expect(userIdViolations('a.ts', src)).toEqual({ calls: 4, violations: [] });
  });

  test('a call without userId is a violation, with its line', () => {
    const src = `const x = 1;\nawait withTenant(t, cb);\nawait withTenant(t, cb, {});\nawait withTenant(t, cb, { maxWait: 1 });`;
    const r = userIdViolations('a.ts', src);
    expect(r.calls).toBe(3);
    expect(r.violations.map((v) => v.line)).toEqual([2, 3, 4]);
  });

  test('withTenantOn reads its options from the fourth argument', () => {
    expect(userIdViolations('a.ts', 'withTenantOn(client, t, cb);').violations).toHaveLength(1);
    expect(userIdViolations('a.ts', 'withTenantOn(client, t, cb, { userId: u });').violations).toEqual([]);
  });

  test('options that cannot be proven to carry userId are violations', () => {
    const cases = [
      'withTenant(t, cb, opts);',
      'withTenant(t, cb, { ...opts });',
      'withTenant(t, cb, { userId: undefined });',
      'withTenant(t, cb, { userId: null });',
      "withTenant(t, cb, { userId: '' });",
      'withTenant(t, cb, { userId: void 0 });',
      'withTenant(t, cb, { userId: null as any });',
      'withTenant(t, cb, { userId: (undefined) });',
      "withTenant(t, cb, { userId: '' as string });",
      'withTenant(t, cb, { userId: undefined! });',
    ];
    for (const src of cases) {
      expect(userIdViolations('a.ts', src).violations, src).toHaveLength(1);
    }
  });

  test('a type assertion around a real userId still passes', () => {
    const src = 'withTenant(t, cb, { userId: u as string });\nwithTenant(t, cb, { userId: scope.userId! });';
    expect(userIdViolations('a.ts', src)).toEqual({ calls: 2, violations: [] });
  });

  test('an aliased import of withTenant is still checked', () => {
    const src = "import { withTenant as wt } from '@/lib/tx';\nawait wt(t, cb);\nawait wt(t, cb, { userId: u });";
    const r = userIdViolations('a.ts', src);
    expect(r.calls).toBe(2);
    expect(r.violations.map((v) => v.line)).toEqual([2]);
  });

  test('comments and string literals are not calls', () => {
    const src = "// withTenant(t, cb)\n/* withTenant(t, cb) */\nconst s = 'withTenant(t, cb)';";
    expect(userIdViolations('a.ts', src)).toEqual({ calls: 0, violations: [] });
  });

  test('every withTenant call in the expert paths names userId, and the scope is not empty', () => {
    const files = expertScopeFiles();
    let calls = 0;
    const violations: string[] = [];
    for (const rel of files) {
      const r = userIdViolations(rel, readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
      calls += r.calls;
      for (const v of r.violations) violations.push(`${rel}:${v.line} ${v.reason}`);
    }
    // Fail-closed: a moved or renamed expert directory must not turn this into a pass.
    expect(files.length, 'expert scope matched no files').toBeGreaterThan(0);
    expect(calls, 'expert scope contains no withTenant call').toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });
});
