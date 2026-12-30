import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { EMAIL_TOKEN_EXEMPT, expectedAppOrigin, isExemptPath, refuseForeignOrigin } from './request-origin';

// NG-659 (B-2): the origin guard lives at the top of each write handler, not in src/proxy.ts.
// This test audits EACH exported write handler (POST/PUT/PATCH/DELETE) with the TypeScript AST:
// the guard must be the FIRST statement, its result must be checked and RETURNED, and the
// function must come from @/lib/request-origin. A text search for the call is not enough: a call
// in an unused helper, or a call whose result is dropped, would pass it. An export form the audit
// does not recognise is a failure, never a silent pass.

const API_ROOT = join(process.cwd(), 'src', 'app', 'api');
const WRITE_NAMES: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const GUARD_MODULE = '@/lib/request-origin';
const GUARD_EXPORT = 'refuseForeignOrigin';

/** A plain function: its own parameters and block body. */
type PlainFn = { params: ts.NodeArray<ts.ParameterDeclaration>; body: ts.Block };

/** One exported write name in a file. `problem` is null when the guard is correct. */
type ExportedWrite = { name: string; problem: string | null };

function isExported(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

/** Local name under which `refuseForeignOrigin` is imported from the guard module, or null. */
function guardLocalName(sf: ts.SourceFile): string | null {
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (st.moduleSpecifier.text !== GUARD_MODULE) continue;
    const named = st.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    for (const el of named.elements) {
      if ((el.propertyName ?? el.name).text === GUARD_EXPORT) return el.name.text;
    }
  }
  return null;
}

/** A plain function (arrow or function expression) with a block body; null for anything else. */
function plainFunction(expr: ts.Expression): PlainFn | null {
  if ((ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) && ts.isBlock(expr.body)) {
    return { params: expr.parameters, body: expr.body };
  }
  return null;
}

/**
 * Null when the body starts with `const x = refuseForeignOrigin(<own first param>); if (x) return x;`;
 * otherwise the first thing that is wrong. The guard's argument must be the handler's OWN first
 * parameter (B-2): a module-level `req`, a parameterless handler, or any other object is refused.
 */
function guardProblem(fn: PlainFn, guard: string | null): string | null {
  if (guard === null) return 'refuseForeignOrigin is not imported from @/lib/request-origin';
  const own = fn.params[0]?.name;
  if (!own || !ts.isIdentifier(own)) return 'the handler has no request parameter of its own (first parameter)';
  const [first, second] = fn.body.statements;
  const decl =
    first && ts.isVariableStatement(first) && first.declarationList.declarations.length === 1
      ? first.declarationList.declarations[0]
      : undefined;
  if (!decl || !ts.isIdentifier(decl.name) || !decl.initializer || !ts.isCallExpression(decl.initializer)) {
    return 'the guard is not the first statement (const x = refuseForeignOrigin(req))';
  }
  const call = decl.initializer;
  if (!ts.isIdentifier(call.expression) || call.expression.text !== guard || call.arguments.length !== 1) {
    return 'the first statement is not a refuseForeignOrigin(req) call';
  }
  const arg = call.arguments[0];
  if (!arg || !ts.isIdentifier(arg) || arg.text !== own.text) {
    return `the guard argument is not the handler's own request parameter (${own.text})`;
  }
  if (!second || !ts.isIfStatement(second) || !ts.isIdentifier(second.expression) || second.expression.text !== decl.name.text) {
    return 'the guard result is not checked right after the call';
  }
  const then =
    ts.isBlock(second.thenStatement) && second.thenStatement.statements.length === 1
      ? second.thenStatement.statements[0]
      : second.thenStatement;
  if (!then || !ts.isReturnStatement(then) || !then.expression || !ts.isIdentifier(then.expression) || then.expression.text !== decl.name.text) {
    return 'the guard result is checked but not returned';
  }
  return null;
}

/** Every exported POST/PUT/PATCH/DELETE of one route file, with the guard verdict for each. */
export function auditExportedWrites(file: string, text: string): ExportedWrite[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const guard = guardLocalName(sf);
  // Top-level functions by name: a function body, or null when the binding is not a plain function.
  const locals = new Map<string, PlainFn | null>();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) locals.set(st.name.text, st.body ? { params: st.parameters, body: st.body } : null);
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) locals.set(d.name.text, d.initializer ? plainFunction(d.initializer) : null);
      }
    }
  }
  const out: ExportedWrite[] = [];
  const UNRECOGNISED = 'unrecognised export form: not a plain function with a block body';
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && isExported(st) && st.name && WRITE_NAMES.has(st.name.text)) {
      out.push({ name: st.name.text, problem: st.body ? guardProblem({ params: st.parameters, body: st.body }, guard) : UNRECOGNISED });
    } else if (ts.isVariableStatement(st) && isExported(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !WRITE_NAMES.has(d.name.text)) continue;
        const fn = d.initializer ? plainFunction(d.initializer) : null;
        out.push({ name: d.name.text, problem: fn ? guardProblem(fn, guard) : UNRECOGNISED });
      }
    } else if (ts.isExportDeclaration(st) && !st.isTypeOnly) {
      if (st.moduleSpecifier) {
        // `export * from` and `export { POST } from` cannot be checked here.
        if (!st.exportClause) out.push({ name: '*', problem: 'export * from a module: cannot be checked' });
        else if (ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) {
            if (WRITE_NAMES.has(el.name.text)) out.push({ name: el.name.text, problem: 're-export from a module: cannot be checked' });
          }
        }
      } else if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          if (!WRITE_NAMES.has(el.name.text)) continue;
          const local = locals.get((el.propertyName ?? el.name).text);
          out.push({
            name: el.name.text,
            problem: local === undefined ? 'export of a name this file does not declare' : local ? guardProblem(local, guard) : UNRECOGNISED,
          });
        }
      }
    }
  }
  return out;
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return name === 'route.ts' ? [full] : [];
  });
}

/** `src/app/api/email/opt-out/route.ts` → `/api/email/opt-out` (the pathname the guard sees). */
function routePathOf(file: string): string {
  return `/api/${relative(API_ROOT, dirname(file)).split(sep).join('/')}`;
}

describe('origin guard audit: fixtures (the audit itself must catch each bypass)', () => {
  const IMPORT = "import { refuseForeignOrigin } from '@/lib/request-origin';\n";
  const summary = (src: string) => auditExportedWrites('fixture/route.ts', src).map((e) => [e.name, e.problem === null]);

  it('passes a handler whose first statement is the checked guard call', () => {
    const src = `${IMPORT}export async function POST(req: Request) {
  const refused = refuseForeignOrigin(req);
  if (refused) return refused;
  return new Response('ok');
}`;
    expect(summary(src)).toEqual([['POST', true]]);
  });

  it('refuses a guard that lives in an unused helper (crw2 M6)', () => {
    const src = `${IMPORT}function guard(req: Request) {
  const refused = refuseForeignOrigin(req);
  if (refused) return refused;
  return null;
}
export async function POST(req: Request) {
  return new Response('ok');
}`;
    expect(summary(src)).toEqual([['POST', false]]);
  });

  it('refuses a guard call whose result is ignored (call present, result dropped)', () => {
    const src = `${IMPORT}export async function POST(req: Request) {
  refuseForeignOrigin(req);
  return new Response('ok');
}`;
    expect(summary(src)).toEqual([['POST', false]]);
  });

  it('refuses a result that is checked but not returned', () => {
    const src = `${IMPORT}export async function POST(req: Request) {
  const refused = refuseForeignOrigin(req);
  if (refused) console.log(refused);
  return new Response('ok');
}`;
    expect(summary(src)).toEqual([['POST', false]]);
  });

  it('refuses a body read before the guard', () => {
    const src = `${IMPORT}export async function POST(req: Request) {
  const body = await req.json();
  const refused = refuseForeignOrigin(req);
  if (refused) return refused;
  return new Response(String(body));
}`;
    expect(summary(src)).toEqual([['POST', false]]);
  });

  it('passes `export const` with an arrow function', () => {
    const src = `${IMPORT}export const POST = async (req: Request) => {
  const refused = refuseForeignOrigin(req);
  if (refused) return refused;
  return new Response('ok');
};`;
    expect(summary(src)).toEqual([['POST', true]]);
  });

  it('refuses a handler wrapped in an unknown higher-order call', () => {
    const src = `${IMPORT}const withSession = (h: (req: Request) => Promise<Response>) => h;
export const PUT = withSession(async (req: Request) => {
  const refused = refuseForeignOrigin(req);
  if (refused) return refused;
  return new Response('ok');
});`;
    expect(summary(src)).toEqual([['PUT', false]]);
  });

  it('passes a local function re-exported under a write name', () => {
    const src = `${IMPORT}async function save(req: Request) {
  const refused = refuseForeignOrigin(req);
  if (refused) return refused;
  return new Response('ok');
}
export { save as PATCH };`;
    expect(summary(src)).toEqual([['PATCH', true]]);
  });

  it('refuses a write name re-exported from another module (cannot be checked here)', () => {
    expect(summary(`export { POST } from './other';`)).toEqual([['POST', false]]);
  });

  it('refuses `export *` (names unknown)', () => {
    expect(auditExportedWrites('fixture/route.ts', `export * from './other';`).some((e) => e.problem !== null)).toBe(true);
  });

  it('refuses a locally defined refuseForeignOrigin (not the guard module)', () => {
    const src = `function refuseForeignOrigin(r: Request) { return null; }
export async function POST(req: Request) {
  const refused = refuseForeignOrigin(req);
  if (refused) return refused;
  return new Response('ok');
}`;
    expect(summary(src)).toEqual([['POST', false]]);
  });

  it('refuses an expression-bodied handler (no block to check)', () => {
    expect(summary(`${IMPORT}export const DELETE = async (req: Request) => new Response('ok');`)).toEqual([['DELETE', false]]);
  });

  // NG-659 B-2: the guard's argument must be the handler's own first parameter.
  it('refuses a guard fed a foreign request object (not the handler parameter)', () => {
    const src = `${IMPORT}const other = new Request('http://x/');
export async function POST(req: Request) {
  const refused = refuseForeignOrigin(other);
  if (refused) return refused;
  return new Response('ok');
}`;
    expect(summary(src)).toEqual([['POST', false]]);
  });

  it('refuses a guard fed a module-level req when the handler takes no parameter', () => {
    const src = `${IMPORT}const req = new Request('http://x/');
export async function POST() {
  const refused = refuseForeignOrigin(req);
  if (refused) return refused;
  return new Response('ok');
}`;
    expect(summary(src)).toEqual([['POST', false]]);
  });

  it('passes a handler whose own first parameter is named _req', () => {
    const src = `${IMPORT}export async function POST(_req: Request) {
  const refused = refuseForeignOrigin(_req);
  if (refused) return refused;
  return new Response('ok');
}`;
    expect(summary(src)).toEqual([['POST', true]]);
  });
});

const writeRoutes = routeFiles(API_ROOT)
  .map((file) => ({
    file,
    rel: relative(process.cwd(), file),
    path: routePathOf(file),
    text: readFileSync(file, 'utf8'),
  }))
  .map((r) => ({ ...r, exports: auditExportedWrites(r.file, r.text) }))
  .filter((r) => r.exports.length > 0);

describe('origin guard covers every session write route (NG-659)', () => {
  it('finds the write routes (guard against an empty scan)', () => {
    expect(writeRoutes.length).toBeGreaterThan(30);
  });

  it('the token exemption is exactly the two opt-out routes, each with a reason (NG-659 L-1, B-4)', () => {
    expect([...EMAIL_TOKEN_EXEMPT.keys()].sort()).toEqual(['/api/email/opt-out', '/api/email/resubscribe']);
    for (const reason of EMAIL_TOKEN_EXEMPT.values()) expect(reason.length).toBeGreaterThan(20);
  });

  it('every token-exempt route is a real write route in the scan', () => {
    const found = writeRoutes.map((r) => r.path);
    for (const path of EMAIL_TOKEN_EXEMPT.keys()) expect(found).toContain(path);
  });

  for (const route of writeRoutes) {
    // Same rule as the runtime guard (B-1): the path decides, never the file's location on disk.
    const exempt = isExemptPath(route.path);
    if (exempt) {
      it(`${route.rel} is exempt (own auth, signature or no browser)`, () => {
        expect(route.text).not.toContain('refuseForeignOrigin(');
      });
      continue;
    }
    for (const handler of route.exports) {
      it(`${route.rel} ${handler.name}: guard first, result returned${handler.problem ? ` — ${handler.problem}` : ''}`, () => {
        expect(handler.problem).toBeNull();
      });
    }
  }
});

describe('refuseForeignOrigin (Request-based)', () => {
  const own = expectedAppOrigin();
  const write = (headers: Record<string, string> = {}) =>
    new Request('http://localhost/api/feedback', { method: 'POST', headers });

  it('yabancı Origin ile yazma: 403 FOREIGN_ORIGIN, no-store', async () => {
    const res = refuseForeignOrigin(write({ origin: 'https://evil.example' }));
    expect(res?.status).toBe(403);
    expect(res?.headers.get('cache-control')).toBe('no-store');
    expect(await res?.json()).toEqual({ error: 'Forbidden', code: 'FOREIGN_ORIGIN' });
  });

  it('kendi Origin ile yazma: null (devam)', () => {
    expect(refuseForeignOrigin(write({ origin: own }))).toBeNull();
  });

  it('Origin yok, Sec-Fetch-Site yok: null (sunucu tarafı istemci)', () => {
    expect(refuseForeignOrigin(write())).toBeNull();
  });

  it('Origin: null + Sec-Fetch-Site same-origin (kendi no-referrer formu): null', () => {
    expect(refuseForeignOrigin(write({ origin: 'null', 'sec-fetch-site': 'same-origin' }))).toBeNull();
  });

  it('Origin: null (opak) yazma, Sec-Fetch-Site yok: 403', () => {
    expect(refuseForeignOrigin(write({ origin: 'null' }))?.status).toBe(403);
  });

  it('Origin yok + Sec-Fetch-Site cross-site: 403 (B-3)', () => {
    expect(refuseForeignOrigin(write({ 'sec-fetch-site': 'cross-site' }))?.status).toBe(403);
  });

  it('URL çözülemezse yöntemle karar verir: yabancı Origin ile yazma 403 (fail closed)', () => {
    const unreadable = { method: 'POST', url: 'not a url', headers: new Headers({ origin: 'https://evil.example' }) } as unknown as Request;
    expect(refuseForeignOrigin(unreadable)?.status).toBe(403);
  });

  it('Origin ve Sec-Fetch-Site yoksa URL okunmaz, null döner', () => {
    const unreadable = { method: 'POST', url: 'not a url', headers: new Headers() } as unknown as Request;
    expect(refuseForeignOrigin(unreadable)).toBeNull();
  });

  it('GET: kontrol edilmez', () => {
    const get = new Request('http://localhost/api/feedback', { method: 'GET', headers: { origin: 'https://evil.example' } });
    expect(refuseForeignOrigin(get)).toBeNull();
  });

  // NG-659 L-1: the opt-out confirm form on a no-referrer page sends `Origin: null`; the
  // one-click RFC 8058 POST sends none. Both reach the handler (the token is the check).
  const to = (path: string, headers: Record<string, string> = {}) =>
    new Request(`http://localhost${path}?t=x`, { method: 'POST', headers });

  it('token-exempt route: Origin: null (opaque, no-referrer form) is not refused', () => {
    expect(refuseForeignOrigin(to('/api/email/opt-out', { origin: 'null' }))).toBeNull();
    expect(refuseForeignOrigin(to('/api/email/resubscribe', { origin: 'null' }))).toBeNull();
  });

  it('token-exempt route: a foreign Origin is not refused either (the token is the authority)', () => {
    expect(refuseForeignOrigin(to('/api/email/opt-out', { origin: 'https://evil.example' }))).toBeNull();
  });

  it('resubscribe-request (B-4) is checked: foreign Origin and cross-site are refused', () => {
    expect(refuseForeignOrigin(to('/api/email/resubscribe-request', { origin: 'https://evil.example' }))?.status).toBe(403);
    expect(refuseForeignOrigin(to('/api/email/resubscribe-request', { 'sec-fetch-site': 'cross-site' }))?.status).toBe(403);
    expect(refuseForeignOrigin(to('/api/email/resubscribe-request', { origin: 'null', 'sec-fetch-site': 'same-origin' }))).toBeNull();
  });

  it('a route that only looks like a token-exempt one is still checked (exact match)', () => {
    expect(refuseForeignOrigin(to('/api/email/opt-out-x', { origin: 'null' }))?.status).toBe(403);
    expect(refuseForeignOrigin(to('/api/email/resubscribe/x', { origin: 'https://evil.example' }))?.status).toBe(403);
  });
});
