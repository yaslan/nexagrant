/**
 * NG-250 — every NexaGrant feature is either bound to the product routes that use it, or
 * listed as unbound with the reason. A bound route really calls the gate with that feature,
 * and a route that sits behind a module has that module in NG_FEATURE_MODULE (review U5:
 * a module-backed feature missing from the map is gated by plan and role only, which skips
 * the module switch — CLAUDE.md rule 4).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NG_FEATURE_MODULE } from './authz';
import {
  NG_DATA_FILE_EXCEPTIONS,
  NG_KEY_ROUTES,
  NG_PIC_ONLY_READERS,
  NG_ROUTE_BINDINGS,
  NG_UNBOUND_FEATURES,
} from './bindings';
import { NG_FEATURE_KEYS } from './features';

const ROOT = path.resolve(__dirname, '../../../..');
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

/** Every route.ts under a directory, repo-relative. */
const routeFiles = (dir: string): string[] =>
  readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return routeFiles(rel);
    return e.name === 'route.ts' ? [rel] : [];
  });

/** Every non-test .ts/.tsx file under a directory, repo-relative. */
const sourceFiles = (dir: string): string[] =>
  readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return sourceFiles(rel);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [rel] : [];
  });

const PARTNER_NAMES = 'cordisPartnerProfile|cordisOrganization|partnerSearchAnnouncement';
const PARTNER_SQL_NAMES = 'CordisPartnerProfile|CordisOrganization|PartnerSearchAnnouncement';
/**
 * A read or write of the partner data: the CORDIS partner tables and the Partner Search
 * announcements (the directory the v1 and page routes serve). The shapes that count (NG-388 K2-2):
 * the Prisma accessor `tx.cordisOrganization`; the bracket accessor `prisma["cordisOrganization"]`;
 * a destructuring `const { cordisOrganization } = tx`; a relation `include` / `select` naming the
 * table; and raw SQL after FROM / JOIN / UPDATE / INTO, bare or schema-qualified (`public."X"`).
 * A bare name in a string, a comment, or a string array (the job manifest lists table names as
 * metadata, `'CordisOrganization',`) does not count.
 */
const PARTNER_TABLE = new RegExp(
  [
    String.raw`\.(?:${PARTNER_NAMES})\b`,
    String.raw`[\w$)\]]\s*\[\s*['"](?:${PARTNER_NAMES})['"]\s*\]`,
    String.raw`\{[^{}]*\b(?:${PARTNER_NAMES})\b[^{}]*\}\s*=(?![=>])`,
    String.raw`\b(?:${PARTNER_NAMES})\s*:\s*(?:true\b|\{)`,
    String.raw`\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:"?public"?\s*\.\s*)?"?(?:${PARTNER_SQL_NAMES})"?\b`,
  ].join('|'),
  'i'
);
/**
 * Every module specifier a file loads: `from '…'` (import and re-export), `import '…'` (a side-effect
 * import, NG-478 B1 E1), `import('…')` and `require('…')` (E7). Each form has its own capture group.
 */
const IMPORT_SPEC =
  /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

/** The repo source files a file imports (`@/…` alias or relative), resolved to existing files. */
const importsOf = (file: string, src: string, known: ReadonlySet<string>): string[] =>
  [...src.matchAll(IMPORT_SPEC)].flatMap((m) => {
    const spec = m[1] ?? m[2] ?? m[3] ?? m[4] ?? '';
    const base = spec.startsWith('@/')
      ? `src/${spec.slice(2)}`
      : spec.startsWith('.')
        ? path.posix.join(path.posix.dirname(file), spec)
        : null;
    if (base === null) return [];
    const hit = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find((c) => known.has(c));
    return hit ? [hit] : [];
  });

/**
 * Every source file that reads partner data, from the files under src/app, src/lib and src/modules
 * (pure: the caller supplies the paths and their text, so fixtures run without the disk):
 * - a file that names the partner tables (PARTNER_TABLE);
 * - a src/lib or src/modules file that imports one of those: one hop only. A helper reads the rows
 *   for its caller, but a transitive closure over lib would reach registries such as the job runner,
 *   which import every task, and would flag every page that enqueues a job. So a lib file that only
 *   imports a lib helper (two hops) is NOT reached; that limit is fixed, not order-dependent;
 * - a src/app file that names the tables or imports a file already in the set. This layer runs to a
 *   fixed point (NG-388 K2-1): an app helper that reads the rows makes its route a reader, whatever
 *   the directory order, so a route behind an excused helper cannot slip through by its name.
 * The paths are sorted first, so the answer is the same for any listing order.
 */
const scanPartnerData = (
  paths: readonly string[],
  source: (f: string) => string,
  picOnly: ReadonlySet<string> = new Set()
): Set<string> => {
  const files = [...new Set(paths)].sort();
  const known = new Set(files);
  const src = new Map(files.map((f) => [f, source(f)] as const));
  const deps = new Map(files.map((f) => [f, importsOf(f, src.get(f) ?? '', known)] as const));
  // NG-472: a PIC-only file (NG_PIC_ONLY_READERS) is neither a reader nor a helper, so the scan
  // does not climb through it; every other file is judged on its own text and imports.
  const named = new Set(files.filter((f) => !picOnly.has(f) && PARTNER_TABLE.test(src.get(f) ?? '')));
  const helpers = new Set(
    files.filter((f) => !picOnly.has(f) && !f.startsWith('src/app/') && (deps.get(f) ?? []).some((d) => named.has(d)))
  );
  const data = new Set([...named, ...helpers]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of files) {
      if (!f.startsWith('src/app/') || data.has(f)) continue;
      if ((deps.get(f) ?? []).some((d) => data.has(d))) {
        data.add(f);
        changed = true;
      }
    }
  }
  return data;
};
/**
 * NG-478 B1: the roots every partner-data scan walks. src/core and src/actions were outside the
 * scan before, so a reader there was in neither the data set nor the known set (review E6).
 */
const SCAN_ROOTS = ['src/app', 'src/core', 'src/actions', 'src/lib', 'src/modules'] as const;
const partnerDataFiles = (): Set<string> =>
  scanPartnerData(SCAN_ROOTS.flatMap(sourceFiles), read, new Set(Object.keys(NG_PIC_ONLY_READERS)));

/**
 * NG-478 B1: a breadth-first walk over the whole import closure of one PIC-only file (no depth cap,
 * no skip list: a registry such as tasks/index.ts or worker.ts is walked like any other file, so a
 * PIC file that reaches a partner reader through it is caught). A reached file that is in the
 * partner-data set, or names the partner tables, is a violation. Returns the violations and how many
 * files the walk visited (0 would mean a vacuous pass).
 *
 * Boundary (B1-K3): only literal specifiers are followed (`import … from "x"`, `import "x"`,
 * `require("x")`, `import("x")`). A dynamic specifier (`import(spec)`, a template literal, a
 * `require(variable)`) is outside this walk and is not caught here.
 */
const picReach = (
  pic: string,
  known: ReadonlySet<string>,
  source: (f: string) => string,
  data: ReadonlySet<string>
): { violations: string[]; visited: number } => {
  const seen = new Set([pic]);
  const violations: string[] = [];
  let frontier = [pic];
  for (let hop = 1; frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const f of frontier) {
      for (const dep of importsOf(f, source(f), known)) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        next.push(dep);
        if (data.has(dep) || PARTNER_TABLE.test(source(dep))) violations.push(`${dep} (hop ${hop}, from ${f})`);
      }
    }
    frontier = next;
  }
  return { violations, visited: seen.size - 1 };
};

/** Reader files under src/app that no NexaGrant binding or excuse covers. */
const unaccountedReaders = (
  data: ReadonlySet<string>,
  bound: ReadonlySet<string>,
  excused: Readonly<Record<string, string>>
): string[] =>
  [...data].filter((f) => f.startsWith('src/app/') && !bound.has(f) && !Object.hasOwn(excused, f)).sort();

/**
 * NG-478 (NG-472 review Ö-1/Ö-2): what a PIC-only file (NG_PIC_ONLY_READERS) may hold, as an
 * allow-list rather than a deny-list. The file touches the partner tables exactly once (every
 * PARTNER_TABLE shape counts: accessor, bracket, destructuring, relation, raw FROM/JOIN), that one
 * touch is `cordisOrganization.findUnique({ where: { organisationId: <any identifier> } })`, and the
 * file runs no raw SQL at all (a raw query can name the table in a way PARTNER_TABLE cannot see).
 * So a findFirst, a $queryRaw or a `tx['cordisOrganization']` added next to the PIC read is caught,
 * which the old deny-list (findMany / the two other table names) let through.
 */
const PIC_ONLY_READ =
  /\.cordisOrganization\.findUnique\(\s*\{\s*where:\s*\{\s*organisationId\s*:\s*[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*\s*\}/;
const RAW_SQL = /\$(?:queryRaw|executeRaw)(?:Unsafe)?\b|\bPrisma\s*\.\s*(?:sql|raw)\b/;
const picOnlyViolations = (text: string): string[] => {
  const out: string[] = [];
  const hits = [...text.matchAll(new RegExp(PARTNER_TABLE.source, 'gi'))];
  if (hits.length !== 1) {
    out.push(`${hits.length} partner-table accesses, want exactly 1: ${hits.map((h) => JSON.stringify(h[0])).join(', ')}`);
  }
  const allowed = PIC_ONLY_READ.exec(text);
  if (!allowed) out.push('no cordisOrganization.findUnique({ where: { organisationId: <pic> } })');
  else if (hits.length === 1 && hits[0]?.index !== allowed.index) out.push('the one partner-table access is not the PIC findUnique');
  if (RAW_SQL.test(text)) out.push('raw SQL in a PIC-only file');
  return out;
};

/** The NG-272 literal every key route must pass: the feature and action in the table, verbatim. */
const keyCallLiteral = (k: { feature: string | null; action: string | null }) =>
  k.feature === null
    ? 'null'
    : `{ action: '${k.action}', feature: '${k.feature}' }`;

describe('NG feature → route bindings (NG-250)', () => {
  it('every feature is bound or unbound-with-reason, never both, never neither', () => {
    // A feature is bound by a session route (NG_ROUTE_BINDINGS) or by an API key door (NG_KEY_ROUTES,
    // NG-657: `call_api` is bound only there).
    const bound = new Set([
      ...NG_ROUTE_BINDINGS.map((b) => b.feature),
      ...NG_KEY_ROUTES.flatMap((k) => (k.feature ? [k.feature] : [])),
    ]);
    for (const key of NG_FEATURE_KEYS) {
      const unbound = Object.hasOwn(NG_UNBOUND_FEATURES, key);
      expect(bound.has(key) !== unbound, `${key}: bound=${bound.has(key)} unbound=${unbound}`).toBe(true);
    }
    for (const reason of Object.values(NG_UNBOUND_FEATURES)) expect(reason.length).toBeGreaterThan(10);
  });

  it.each(NG_ROUTE_BINDINGS.map((b) => [`${b.method} ${b.route} → ${b.feature}`, b] as const))(
    '%s calls the gate with that feature and action',
    (_name, b) => {
      expect(existsSync(path.join(ROOT, b.file)), b.file).toBe(true);
      const src = read(b.file);
      if (b.kind === 'page') {
        // A server component page: the gate renders the refusal (page-gate.tsx), it does not return a 403.
        expect(src).toContain('export default async function');
        expect(src).toMatch(new RegExp(`ngPageGate\\([^)]*'${b.action}',\\s*'${b.feature}'`));
      } else if (b.gateFile) {
        // NG-250 r7: the route hands off to its handler, which calls the gate after its own role
        // and module doors (so a refused role keeps the route's NG-64 body).
        expect(src).toContain(`export async function ${b.method}`);
        expect(src).toContain(`from '@/${b.gateFile.replace(/^src\//, '').replace(/\.ts$/, '')}'`);
        const handler = read(b.gateFile);
        expect(handler).toMatch(new RegExp(`ngGateResponseInTx\\([^)]*'${b.action}',\\s*'${b.feature}'`));
        // …and after the doors: the gate call sits below the module/role decision in the same helper.
        expect(handler.indexOf('ngGateResponseInTx(')).toBeGreaterThan(handler.indexOf('await accessOf(tx, caller)'));
      } else {
        expect(src).toContain(`export async function ${b.method}`);
        expect(src).toMatch(new RegExp(`ngGateResponse\\([^)]*'${b.action}',\\s*'${b.feature}'`));
      }
    }
  );

  /**
   * NG-272: a key route's gate is the literal its file passes to the key door, so it cannot be
   * dropped or changed without this table changing too. Every /api/v1 handler is listed.
   */
  it('NG-272: every /api/v1 route is in NG_KEY_ROUTES, and no listed route is missing', () => {
    const v1 = routeFiles('src/app/api/v1');
    expect(v1.length).toBeGreaterThan(0);
    const listed = new Set(NG_KEY_ROUTES.filter((k) => k.door === 'api').map((k) => k.file));
    expect(v1.filter((f) => !listed.has(f)), 'v1 route with no key gate entry').toEqual([]);
    for (const k of NG_KEY_ROUTES.filter((x) => x.door === 'api')) {
      expect(existsSync(path.join(ROOT, k.file)), k.file).toBe(true);
    }
  });

  it.each(NG_KEY_ROUTES.map((k) => [`${k.door} ${k.file}`, k] as const))(
    '%s passes its NG-272 gate literal to the key door',
    (_name, k) => {
      const src = read(k.file);
      const door = k.door === 'api' ? 'authenticateApiKey' : 'authenticateCordisRequest';
      const literal = keyCallLiteral(k);
      expect(src, `${door}(req, ${literal}) missing in ${k.file}`).toContain(`${door}(req, ${literal})`);
      if (k.feature === null) {
        expect(k.reason ?? '', `${k.file} has no feature and no reason`).toMatch(/\S.{19,}/);
      }
    }
  );

  it('NG-272: a key route that is bound to a feature is also in NG_KEY_ROUTES with the same feature', () => {
    for (const b of NG_ROUTE_BINDINGS.filter((x) => x.file.startsWith('src/app/api/cordis/'))) {
      const key = NG_KEY_ROUTES.find((k) => k.file === b.file);
      expect(key, `${b.file} has a session gate but no key gate`).toBeDefined();
      expect(key?.feature).toBe(b.feature);
    }
  });

  /** NG-388: every /api/cordis handler has a key gate entry, not only the ones that read partner data. */
  it('NG-388: every /api/cordis route is in NG_KEY_ROUTES with the cordis door', () => {
    const cordis = routeFiles('src/app/api/cordis');
    expect(cordis.length).toBeGreaterThan(0);
    const listed = new Set(NG_KEY_ROUTES.filter((k) => k.door === 'cordis').map((k) => k.file));
    expect(cordis.filter((f) => !listed.has(f)), 'cordis route with no key gate entry').toEqual([]);
  });

  it('a route behind a module names that module in NG_FEATURE_MODULE (U5)', () => {
    for (const b of NG_ROUTE_BINDINGS) {
      expect(NG_FEATURE_MODULE[b.feature] ?? null, `${b.feature} @ ${b.route}`).toBe(b.module);
      if (b.module) {
        // The module check is real: the route or its declared guard names the module.
        const guard = read(b.moduleGuardFile ?? b.file);
        expect(guard, `${b.moduleGuardFile ?? b.file} does not gate ${b.module}`).toMatch(new RegExp(`'${b.module}'|\\b${b.module}\\b`));
      }
    }
  });

  it('every module in NG_FEATURE_MODULE stands behind at least one bound route', () => {
    for (const [feature, moduleId] of Object.entries(NG_FEATURE_MODULE)) {
      expect(NG_ROUTE_BINDINGS.some((b) => b.feature === feature && b.module === moduleId), feature).toBe(true);
    }
  });

  it('the review measurement: partner_search is no longer outside the map', () => {
    expect(NG_FEATURE_MODULE.partner_search).toBe('M1');
    expect(Object.keys(NG_FEATURE_MODULE).length).toBeGreaterThan(0);
  });

  /**
   * Review B1 (NG-250): the table listed six API routes and the test read only those, so the
   * partner directory page served the same CORDIS rows with no plan gate. Read the other way
   * round: every file under src/app that touches partner-search data is bound or excused.
   */
  it('reverse coverage: every src/app file reading partner-search data is bound or excused with a reason', () => {
    // Reach is the import graph (NG-388): a file reads partner data when it names the partner
    // tables, or imports a file that does, in any of src/app, src/lib or src/modules. No list of
    // module names. Covered as written: a route under src/app, however it reaches a reader through
    // src/app helpers (any depth); a src/lib or src/modules helper that names the tables, and a
    // route that imports it (one lib hop). Not covered: a lib file that imports a lib helper
    // which reads the tables (two lib hops), which the one-hop rule leaves out on purpose.
    // (review F1, NG-250: the v1 routes reading listAnnouncements / coordinatorLeaders read the data
    // through a helper and a name list missed them; review B1: the pages were not checked at all.)
    const readers = [...partnerDataFiles()].filter((f) => f.startsWith('src/app/')).sort();
    expect(readers.length).toBeGreaterThan(0);
    // A key route with a feature is bound too (NG-272): its gate is the authenticateApiKey call.
    const bound = new Set([
      ...NG_ROUTE_BINDINGS.map((b) => b.file),
      ...NG_KEY_ROUTES.filter((k) => k.feature !== null).map((k) => k.file),
    ]);
    const unaccounted = readers.filter((f) => !bound.has(f) && !Object.hasOwn(NG_DATA_FILE_EXCEPTIONS, f));
    expect(unaccounted, 'partner-search data read with no NexaGrant gate and no reason').toEqual([]);
    // No stale entry: an excused file still exists and still reads the data, and is not also bound.
    for (const [file, reason] of Object.entries(NG_DATA_FILE_EXCEPTIONS)) {
      expect(readers, `${file} is excused but does not read partner-search data`).toContain(file);
      expect(bound.has(file), `${file} is both bound and excused`).toBe(false);
      expect(reason.length).toBeGreaterThan(20);
    }
  });

  /**
   * NG-472 (NG-468 review Ö-1): the excuse is per file and narrow. Each PIC-only file must still
   * exist and must still hold exactly the one-row PIC read it is excused for; a file that starts to
   * read other partner rows loses the excuse. The fixture below proves the other half.
   * NG-478: checked by allow-list (picOnlyViolations), not by a list of forbidden calls.
   */
  it('NG-472: every PIC-only reader exists and reads the tenant PIC row only', () => {
    expect(Object.keys(NG_PIC_ONLY_READERS).length).toBeGreaterThan(0);
    for (const [file, reason] of Object.entries(NG_PIC_ONLY_READERS)) {
      expect(existsSync(path.join(ROOT, file)), file).toBe(true);
      expect(reason.length, file).toBeGreaterThan(20);
      expect(picOnlyViolations(read(file)), `${file} must hold the one PIC read and nothing else`).toEqual([]);
    }
  });

  /**
   * NG-478 B1 (review): the allow-list reads only a PIC-only file's own text. A PIC-only file that
   * imports a helper which reads the partner tables would reach the rows through the excuse unseen,
   * so no PIC-only file may reach a file in the partner-data set through any chain of literal imports.
   * Boundary: literal specifiers only; a dynamic `import(x)` / `require(x)` is outside this check.
   */
  it('NG-478 B1: no PIC-only file reaches a partner-reading file through its full literal import closure', () => {
    const known = new Set(SCAN_ROOTS.flatMap(sourceFiles));
    const data = partnerDataFiles();
    for (const file of Object.keys(NG_PIC_ONLY_READERS)) {
      const { violations, visited } = picReach(file, known, read, data);
      // Non-vacuous: the walk really followed imports from the file (the real file imports its types).
      expect(visited, `${file}: the walk visited no file`).toBeGreaterThan(0);
      expect(violations, `${file} reaches a partner-reading file`).toEqual([]);
    }
  });

  /**
   * NG-478 B1 fixtures: the four shapes the review named as escapes (E1 side-effect import, E5 two
   * hops, E6 a reader under src/core, E7 require). Each must be rejected; the allowed case proves the
   * walk does not flag an ordinary helper.
   */
  describe('NG-478 B1 reach (fixtures)', () => {
    const PIC = 'src/lib/evidence/org-type-source.ts';
    const JOB = 'src/lib/k2-cordis/partnerProfileJob.ts';
    const ZZA = 'src/lib/evidence/zz-tmp-a.ts';
    const ZZB = 'src/lib/evidence/zz-tmp-b.ts';
    const ZZC = 'src/lib/evidence/zz-tmp-c.ts';
    const ZZD = 'src/lib/evidence/zz-tmp-d.ts';
    const CORE = 'src/core/zz-tmp-core.ts';
    const WORKER = 'src/lib/jobs/worker.ts';
    const ORG = 'src/lib/org-type.ts';
    const jobText = 'export const run = () => prisma.cordisPartnerProfile.findMany();\n';
    const reach = (files: Record<string, string>) => {
      const paths = Object.keys(files).sort();
      const source = (f: string) => files[f] ?? '';
      const known = new Set(paths);
      const data = scanPartnerData(paths, source, new Set([PIC]));
      return picReach(PIC, known, source, data).violations;
    };

    it('allowed: a PIC file that imports an ordinary helper is not flagged', () => {
      expect(reach({ [PIC]: "import { x } from '@/lib/org-type';\n", [ORG]: 'export const x = 1;\n' })).toEqual([]);
    });

    it.each([
      ['E1 side-effect import', `import "@/lib/k2-cordis/partnerProfileJob";\nexport const p = 1;\n`],
      ['E7 require', `const j = require("@/lib/k2-cordis/partnerProfileJob");\nexport const p = 1;\n`],
      ['E5 two-hop chain', `export * from "@/lib/evidence/zz-tmp-a";\n`],
      ['E6 reader under src/core', `import { rows } from "@/core/zz-tmp-core";\nexport const p = rows;\n`],
      ['K5 side-effect import of the job runner', `import "@/lib/jobs/worker";\nexport const p = 1;\n`],
    ])('rejected: %s', (_name, picSrc) => {
      const files: Record<string, string> = {
        [PIC]: picSrc,
        [JOB]: jobText,
        [ZZA]: 'export * from "./zz-tmp-b";\n',
        [ZZB]: 'export * from "@/lib/k2-cordis/partnerProfileJob";\n',
        [CORE]: 'export const rows = () => prisma.cordisOrganization.findMany();\n',
        [WORKER]: 'import "@/lib/k2-cordis/partnerProfileJob";\nexport const run = 1;\n',
      };
      // Only the PIC file's own text decides the route: the other files are the targets it can reach.
      expect(reach(files)).not.toEqual([]);
    });

    it('rejected: K8 four-hop chain (no depth cap)', () => {
      const files: Record<string, string> = {
        [PIC]: `export * from "@/lib/evidence/zz-tmp-a";\nexport const p = 1;\n`,
        [ZZA]: 'export * from "./zz-tmp-b";\n',
        [ZZB]: 'export * from "./zz-tmp-c";\n',
        [ZZC]: 'export * from "./zz-tmp-d";\n',
        [ZZD]: 'export * from "@/lib/k2-cordis/partnerProfileJob";\n',
        [JOB]: jobText,
      };
      expect(reach(files)).not.toEqual([]);
    });
  });

  /** NG-478: the allow-list against the three additions the NG-472 review named, and Ö-2 (any name). */
  describe('NG-478 PIC-only allow-list (fixtures)', () => {
    const ok = [
      'const org = await tx.cordisOrganization.findUnique({',
      '  where: { organisationId: pic },',
      '  select: { activityType: true, sme: true },',
      '});',
    ].join('\n');

    it.each([
      ['the shape the file has today', ok],
      ['another variable name (Ö-2)', ok.replace('organisationId: pic', 'organisationId: tenantPic')],
      ['a property path', ok.replace('organisationId: pic', 'organisationId: tenant?.pic')],
    ])('allowed: %s', (_name, text) => {
      expect(picOnlyViolations(text)).toEqual([]);
    });

    it.each([
      ['a findFirst', `${ok}\nconst any = await tx.cordisOrganization.findFirst({ where: { country: 'DE' } });`],
      ['a $queryRaw', `${ok}\nconst rows = await tx.$queryRaw\`SELECT * FROM "CordisOrganization"\`;`],
      ['a bracket accessor', `${ok}\nconst rows = await tx['cordisOrganization'].findMany();`],
      ['a $queryRaw whose table name the scan cannot read', `${ok}\nconst rows = await tx.$queryRawUnsafe('SELECT * FROM ' + T);`],
      ['the PIC read swapped for a findMany', ok.replace('findUnique', 'findMany')],
      ['no partner read at all', 'export const x = 1;'],
    ])('rejected: %s', (_name, text) => {
      expect(picOnlyViolations(text)).not.toEqual([]);
    });
  });

  it('B1: the partner pages and the two partner-search API routes are bound to partner_search', () => {
    const want = [
      ['page', 'src/app/[locale]/(app)/[workspace]/partners/page.tsx'],
      ['page', 'src/app/[locale]/(app)/[workspace]/partners/[pic]/page.tsx'],
      ['page', 'src/app/[locale]/(app)/[workspace]/partners/leaders/page.tsx'],
      ['route', 'src/app/api/organizations/[pic]/announcements/route.ts'],
      ['route', 'src/app/api/topics/[identifier]/partner-signal/route.ts'],
    ] as const;
    for (const [kind, file] of want) {
      expect(NG_ROUTE_BINDINGS.find((b) => b.file === file), file).toMatchObject({ kind, feature: 'partner_search', module: 'M1' });
    }
  });
});

/**
 * NG-388 K2 (PR #473 review): the reverse scan must not depend on file order, and must not miss
 * the real ways a module touches the partner tables. Fixtures are in-memory, so they run on any OS.
 */
describe('NG-388 partner-data scan (fixtures)', () => {
  const READER = 'src/lib/ng388-c/reader.ts';
  const HELPER = 'src/app/api/ng388-c/helper.ts';
  const route = (dir: string) => `src/app/api/ng388-c/${dir}/route.ts`;
  const readerText = 'export const rows = () => prisma.cordisOrganization.findMany();\n';
  const helperText = "import { rows } from '@/lib/ng388-c/reader';\nexport const load = () => rows();\n";
  const routeText = "import { load } from '../helper';\nexport async function GET() { return load(); }\n";
  const EXCUSED = { [HELPER]: 'fixture: helper reads through the excused reader, route binding is the test subject' };

  /** Mutant C (review K2-1): the route sits in directory `dir`; the helper is excused, the route is not bound. */
  const mutantC = (dir: string) => {
    const files: Record<string, string> = { [READER]: readerText, [HELPER]: helperText, [route(dir)]: routeText };
    // Listed in sorted order, which is the order readdirSync gives on disk for these names.
    const paths = Object.keys(files).sort();
    return { paths, source: (f: string) => files[f] ?? '' };
  };

  it.each(['a', 'z'])('route under src/app/api/ng388-c/%s behind an excused helper is flagged', (dir) => {
    const { paths, source } = mutantC(dir);
    const data = scanPartnerData(paths, source);
    expect(unaccountedReaders(data, new Set(), EXCUSED), `route dir ${dir}`).toEqual([route(dir)]);
  });

  it('K2-1: the result does not depend on the order the files are listed in', () => {
    const { paths, source } = mutantC('a');
    const forward = [...scanPartnerData(paths, source)].sort();
    const backward = [...scanPartnerData([...paths].reverse(), source)].sort();
    expect(backward).toEqual(forward);
  });

  /** K2-2: every real access shape the reviewer named, plus the shapes that must not count. */
  it.each([
    ['prisma accessor', 'await tx.cordisOrganization.findMany()', true],
    ['raw FROM quoted', 'SELECT * FROM "CordisOrganization"', true],
    ['raw schema-qualified', 'SELECT * FROM public."CordisOrganization"', true],
    ['raw schema-qualified JOIN', 'JOIN public . "CordisPartnerProfile" p ON 1=1', true],
    ['destructured accessor', 'const { cordisOrganization: co } = tx', true],
    ['destructured shorthand', 'const { cordisOrganization } = tx', true],
    ['bracket accessor', 'await prisma["cordisOrganization"].count()', true],
    ['bracket single quote', "await prisma['partnerSearchAnnouncement'].count()", true],
    ['relation include', 'findMany({ include: { cordisOrganization: true } })', true],
    ['relation select object', 'findMany({ select: { cordisOrganization: { select: { id: true } } } })', true],
    ['string-only mention', "const note = 'the cordisOrganization table'", false],
    ['m1 manifest array element', "  'CordisOrganization',", false],
    ['const string array', "const TABLES = ['partnerSearchAnnouncement'];", false],
    ['unrelated code', 'const a = 1; // nothing here', false],
  ])('K2-2 pattern: %s → %s', (_name, text, expected) => {
    expect(PARTNER_TABLE.test(text)).toBe(expected);
  });

  /**
   * NG-472: the PIC-only excuse is per file. An evidence route that imports the PIC-only helper is
   * NOT a reader by that import alone; but the same route with a partner findMany added IS flagged
   * (the negative case: the excuse must not widen to the evidence files).
   */
  describe('NG-472 PIC-only excuse (fixtures)', () => {
    const PIC = 'src/lib/evidence/org-type-source.ts';
    const EVIDENCE = 'src/app/[locale]/(app)/[workspace]/evidence/actions.ts';
    const picText = "export const pic = (tx) => tx.cordisOrganization.findUnique({ where: { organisationId: pic }, select: {} });\n";
    const evidenceText = "import { pic } from '@/lib/evidence/org-type-source';\nexport async function upload() { return pic(tx); }\n";
    const fixture = (evidence: string) => {
      const files: Record<string, string> = { [PIC]: picText, [EVIDENCE]: evidence };
      const paths = Object.keys(files).sort();
      return { paths, source: (f: string) => files[f] ?? '' };
    };
    const picOnly = new Set([PIC]);

    it('an evidence route that only imports the PIC helper is not a reader', () => {
      const { paths, source } = fixture(evidenceText);
      expect([...scanPartnerData(paths, source, picOnly)]).toEqual([]);
    });

    it('without the excuse the same import makes the evidence route a reader (the old wide excuse was needed)', () => {
      const { paths, source } = fixture(evidenceText);
      expect([...scanPartnerData(paths, source)].sort()).toEqual([PIC, EVIDENCE].sort());
    });

    it('negative: a partner findMany added to the evidence route is flagged even with the PIC excuse', () => {
      const bad = evidenceText + 'export const leak = () => prisma.cordisOrganization.findMany();\n';
      const { paths, source } = fixture(bad);
      expect(unaccountedReaders(scanPartnerData(paths, source, picOnly), new Set(), {})).toEqual([EVIDENCE]);
    });
  });

  it('K2-2: the real m1 manifest, which lists the table names as metadata, is not a reader', () => {
    expect(PARTNER_TABLE.test(read('src/modules/m1/manifest.ts'))).toBe(false);
  });
});
