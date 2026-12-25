/**
 * The scanner behind `pnpm rls:bypass-check` (scripts/check-tenant-bypass.ts).
 *
 * Kept separate from the gate for the same reason scripts/rls-migrations.ts is:
 * the gate decides *policy* (what is allowed), this file decides *fact* (what is
 * in the tree). A unit test can then drive the fact half without a baseline.
 *
 * ---------------------------------------------------------------------------
 * What it looks for, and why each rule is shaped the way it is
 * ---------------------------------------------------------------------------
 *
 * CHECK A — a tenant-scoped model reached through the `prisma` singleton.
 *
 *   `withTenant(tenantId, (tx) => tx.model.op(...))` hands its callback a
 *   *transaction* client on which `set_config('app.tenant_id', …)` has been
 *   run. The `prisma` singleton is a different connection with no such setting,
 *   so `prisma.<model>.<op>()` is outside every tenant scope — including when
 *   it is written *inside* a withTenant callback, where it would also escape
 *   the transaction. That makes the rule decidable from the accessor alone: no
 *   scope analysis, no false "it might be wrapped".
 *
 *   Under the `fabrika` role (SUPERUSER, BYPASSRLS) such a call quietly returns
 *   every tenant's rows. Under `fabrika_app` (NOBYPASSRLS) it returns none.
 *   Both are wrong; the gate exists so the day the role changes is not the day
 *   we find out which call sites depend on it.
 *
 * CHECK B — a tenant id that falls back instead of refusing.
 *
 *   B1 `tenantId ? { … } : { … }` with no tenantId on the false side. The
 *      filter does not narrow, it *disappears*: `{}` is every tenant's rows and
 *      `{ id }` is a lookup by id across tenants. Fixed twice in this repo and
 *      found alive in three more files afterwards
 *      (TASK-MTRKV9JGY7OQY, TASK-MTUGJTD5HZDW0, TASK-MTU6I3V2R30M8).
 *   B2 `tenantId: x ?? 'something'` / `x || y`. src/lib/db.ts is explicit that
 *      "no tenant" is a refusal in this codebase, never a wider query and never
 *      an invented name; `assertTenantScope` rejects `''` for that reason.
 *      `?? null` / `?? undefined` are NOT flagged: a nullable tenantId column
 *      (ConceptTemplate, Document, Chunk) is an honest absence.
 *
 * CHECK C — `prisma as unknown as TenantTx` outside src/lib/db.ts.
 *
 *   src/lib/db.ts:95 names this hole in its own docstring: the nominal brand on
 *   TenantTx stops a bare `prisma` at the type boundary, and `as unknown as`
 *   walks straight past it. The brand is minted in exactly one place
 *   (withTenantOn, beside set_config); any other mint is a claim of tenant
 *   scope that nothing checked.
 *
 * CHECK D — a sanctioned cross-tenant escape, counted so it stays sanctioned.
 *
 *   `withSystemScope(purpose, context, cb)` (src/lib/system-scope.ts) opens the
 *   `system_scope` RLS policy for one transaction, which is how the 35 call
 *   sites recorded as `allowed` here return rows at all under a NOBYPASSRLS
 *   role. Moving a call onto it takes the call OUT of CHECK A: the accessor
 *   becomes `tx.`, not `prisma.`, and the baseline entry falls to zero.
 *
 *   Without this check that is a mute button — the escape hatch would be the
 *   one way to make a finding disappear. So every `withSystemScope(` in src/**
 *   is a finding in its own right, keyed by purpose, helper and the enclosing
 *   named function (`system-scope:<purpose>/<helper>@<fn>`, NG-593) — never by
 *   line, so an edit above the call does not move the key — plus a digest of
 *   its argument list (`~<digest>`, NG-592 round 2), so a changed callback body
 *   is a new key and the old reason goes stale — and has to be
 *   recorded in the baseline with `kind: "system-scope"` and a written reason.
 *   The gate refuses a check-D entry recorded under any other kind, and refuses
 *   a check-A/B/C entry recorded as "system-scope", so a bypass cannot be
 *   relabelled into the quiet list. A call does not leave the ratchet by moving
 *   onto the sanctioned path; it changes which ratchet holds it.
 *
 *   The purpose is read from the RAW source, not the comment-blanked copy,
 *   because blanking removes string literals — and this file's own docstring
 *   would otherwise be a call site. The call POSITION still comes from the
 *   blanked copy, so a `withSystemScope(` quoted in prose is not a finding.
 *
 *   The identity path (ADR-0013 §7, NG-529, NG-565) is a second sanctioned
 *   cross-tenant write, counted under the same check and kind:
 *     - `createIdentityUserIn(` — the helper in src/lib/system-scope.ts, found
 *       on the blanked copy, so a mention in prose is not a call.
 *     - `identity_create_user(` — the SECURITY DEFINER function itself, written
 *       as SQL inside a template literal. Blanking would erase it, so it is read
 *       from the RAW lines, skipping lines that are comments (`//`, `*`, `/*`).
 *   Subjects: `identity-create:helper@<fn>~<digest>` (a call; NG-608: the digest
 *   is the call's argument list, as CHECK D's system-scope key has it),
 *   `identity-create:alias` (an aliased import, always a finding),
 *   `identity-create:reference` (a non-call use of the helper's name, outside
 *   import clauses), `identity-create:sql@<fn>~<digest>` (a direct call of the SQL
 *   name, read from the comment-blanked text so a line break inside it still
 *   matches; NG-608: digested the same way), `identity-create:sql-dynamic` (any other
 *   occurrence of the name prefix, including one built at run time). The home
 *   file (SYSTEM_SCOPE_HOME) exempts only the helper's declaration line.
 *
 * CHECK E — the two shapes CHECK A cannot see, because the accessor is right
 * and the SCOPE is missing (TASK-MTWOVYEKUDNZY, FA-47 / FA-50).
 *
 *   E1 `prisma.$transaction((tx) => … tx.<tenant model>.<op>( … )`. The accessor
 *      is `tx.`, so CHECK A is silent — but this `tx` came from the bare
 *      singleton, not from withTenant/withSystemScope, so no set_config ran on
 *      it and it is outside every tenant scope exactly as `prisma.` is. The
 *      block is the balanced-parenthesis span of the `$transaction(` call, read
 *      on the comment-blanked copy; a line window would cut a wrapped callback
 *      in half and judge the wrong half. The callback's parameter name is read
 *      from the block (`(tx) =>`, `async (client) =>`), `tx` when unreadable.
 *      The receiver is the same set E2 uses: `prisma`, or a variable the file
 *      assigns as `<x> ?? prisma` — `db.$transaction(…)` on
 *      `const db = client ?? prisma` is a bare transaction whenever the caller
 *      omitted the client, and nothing at the call site says which it was
 *      (PR #121 review, crw3-gnd finding 3).
 *
 *      Exemption, by boss decision K-570148 = A: a block that calls
 *      `bindTransactionToTenant(tx, …)` (src/lib/legal/registration-consent.ts)
 *      is bound by the same `set_config('app.tenant_id', …, true)` that
 *      withTenantOn runs, applied at the first moment a tenant id exists — the
 *      registration flow, where the tenant is CREATED inside the transaction
 *      that then writes its Membership and Workspace, and withTenant cannot
 *      open because there is nothing to scope to yet. Accesses AFTER the bind
 *      call are exempt and reported as an information line, never a finding
 *      and never a baseline entry; an access BEFORE it is still a finding,
 *      because at that point the transaction is as bare as the singleton.
 *
 *      The bind only counts when it binds THIS transaction, unconditionally
 *      (PR #121 review, crw3-gnd finding 2): its first argument must be the
 *      callback's own parameter — `bindTransactionToTenant(prisma, id)` inside
 *      the block binds some other connection — and the call must be a
 *      statement at the top level of the callback body, so a bind parked in
 *      an `if` branch, a nested block or a nested function does not exempt the
 *      accesses that run whether or not that branch did. The check is
 *      lexical (brace depth one inside the block, preceded by `{`, `;` or
 *      `}`), not a flow analysis; a bind the rule cannot see is simply not an
 *      exemption, and the block is judged as bare — the safe direction.
 *
 *   E2 a tenant-scoped relation reached THROUGH a model that is not itself
 *      tenant-scoped: `prisma.tenant.findMany({ include: { _count: { select:
 *      { users } } } })`, `prisma.plan.findMany({ include: { assignments } })`,
 *      `prisma.tenant.findUnique({ include: { subscription } })`. The root
 *      table has no tenant_isolation policy, so the read returns its row; the
 *      joined table does, so under fabrika_app the relation comes back EMPTY —
 *      every tenant "has 0 members", every private plan "is assigned to
 *      nobody", a paying tenant "has no subscription" (all three measured,
 *      TASK-MTWOVYEKUDNZY-crw2-gnd.md). Convincing, wrong, and silent.
 *
 *      The relation names come from the generated client's DMMF
 *      (`Prisma.dmmf.datamodel.models`, `kind === 'object'` fields whose type
 *      is in tenantScopedModels()), never from a guessed list: a renamed or
 *      added relation is covered the moment `pnpm db:generate` runs. The
 *      receiver is `prisma` (the singleton, never in a scope), a variable the
 *      file assigns as `<x> ?? prisma` (an optional client that FALLS BACK to
 *      the singleton — src/lib/billing.ts's `const db = client ?? prisma` is
 *      the live instance, and every caller that omits the client lands on the
 *      bare path), or the callback parameter of a bare E1 block. Reads inside a
 *      withTenant / withSystemScope callback use that callback's `tx` and are
 *      never a finding. The argument body is searched for the relation as a
 *      property key, so `include`, `select`, `_count.select` and a `where`
 *      relation filter all count — each of them joins the policed table.
 *
 *   Both record under kind "allowed" or "debt" like A/B/C. The gate refuses
 *   an E entry recorded as "system-scope": leaving a scope through the
 *   sanctioned path is CHECK D, and a bare transaction is not that path.
 *
 * ---------------------------------------------------------------------------
 * Two deliberate limits, stated rather than hidden
 * ---------------------------------------------------------------------------
 *
 * 1. It reads the git INDEX, not the working tree. Six agents share this
 *    worktree; an untracked probe script belonging to someone else must not
 *    turn this gate red here and green in CI. New files are covered from the
 *    moment they are `git add`ed, which is also when githooks/pre-commit runs.
 *
 * 2. CHECKS A, B, C and E scan src/** only, and skip *.test.ts / *.spec.ts /
 *    __tests__/ inside it. Fixtures create and delete rows across tenants on
 *    purpose, and scripts/ are operator tools that run as `fabrika`
 *    deliberately. Those counts are reported, not judged — see the gate's
 *    closing summary, so the exclusion is visible instead of silent.
 *    CHECK D is the one exception: it also reads scripts/*.ts (NG-565) and
 *    prisma/*.ts (NG-592). An operator script or seeder that leaves a tenant
 *    scope, or that creates a User row through identity_create_user, is exactly
 *    the call the ratchet exists for (scripts/create-superadmin.ts is the live
 *    example; prisma/seed-m6-evaluations.ts is the seeder one).
 *
 * 3. CHECK E judges the call site it can see, not the helper it calls. A bare
 *    `$transaction` that hands `tx` to a function in another file
 *    (`createInvoiceForPayment(tx, …)`, `bootstrapOAuthTenant(tx, …)`) is not
 *    followed; what that helper does with `tx` is that helper's own call
 *    sites, and only a `tx.<model>` written in the block is judged here.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Prisma } from '@prisma/client';
import * as ts from 'typescript';
import { NULLABLE_TENANT, SYSTEM_WIDE, tenantScopedModels } from './rls-models';

/**
 * BLIND (NG-598): the state machine ended inside a string, template or block comment, so the rest
 * of the file was read as text and no check saw it. Always a finding (fail-closed), never baselined.
 */
export type CheckId = 'A' | 'B1' | 'B2' | 'C' | 'D' | 'E1' | 'E2' | 'BLIND';

/**
 * Which checks record under kind "system-scope". Exactly one: CHECK D is the
 * sanctioned path, and only a call ON that path may be listed as being on it.
 * Every other check — A/B/C and the E family alike — records a bypass under
 * "allowed" or "debt". The gate derives its kind↔check rule from this set so
 * a new check cannot be added without being placed on one side of the line.
 */
export const SYSTEM_SCOPE_CHECKS: ReadonlySet<CheckId> = new Set<CheckId>(['D']);

export type BaselineKind = 'allowed' | 'debt' | 'system-scope';

/** True when a baseline entry's kind is legal for its check. */
export function kindMatchesCheck(check: CheckId, kind: BaselineKind): boolean {
  return SYSTEM_SCOPE_CHECKS.has(check) ? kind === 'system-scope' : kind !== 'system-scope';
}

/**
 * Checks no baseline entry may cover (NG-601 B-2). BLIND says "the rest of this file was not
 * read", so there is no call site a reason could describe: an entry for it would mute every
 * check after the blind point. Structural, like kindMatchesCheck: an entry is refused, and a
 * BLIND finding never matches one.
 */
export const NEVER_BASELINED: ReadonlySet<CheckId> = new Set<CheckId>(['BLIND']);

/** What the comparison needs from a baseline entry. */
export interface BaselineKey {
  check: CheckId;
  file: string;
  subject: string;
  count: number;
}

export interface BaselineComparison<E extends BaselineKey> {
  /** Findings no entry covers (every BLIND finding lands here). */
  introduced: Finding[];
  grown: { entry: E; found: Finding[] }[];
  shrunk: { entry: E; found: number }[];
  /**
   * NG-592 round 2: an entry whose call is still in the tree but whose body digest
   * changed. The old entry no longer matches, and its reason was written for the old
   * body. Every such finding is also in `introduced`; this list only says WHICH entry
   * went stale, so the gate can say so. Never auto-renewed: a new entry needs a reason.
   */
  stale: { entry: E; replacedBy: Finding[] }[];
  /** Entries for a check in NEVER_BASELINED: the gate fails on each. */
  unbaselinable: E[];
}

function baselineKeyOf(f: { check: string; file: string; subject: string }): string {
  return `${f.check}|${f.file}|${f.subject}`;
}

/** The gate's ratchet, as a pure function: findings against the recorded entries. */
export function compareToBaseline<E extends BaselineKey>(
  findings: Finding[],
  entries: E[]
): BaselineComparison<E> {
  const actual = new Map<string, Finding[]>();
  for (const f of findings) {
    const list = actual.get(baselineKeyOf(f));
    if (list) list.push(f);
    else actual.set(baselineKeyOf(f), [f]);
  }
  const unbaselinable = entries.filter((e) => NEVER_BASELINED.has(e.check));
  const expected = new Map<string, E>();
  for (const e of entries) {
    if (!NEVER_BASELINED.has(e.check)) expected.set(baselineKeyOf(e), e);
  }

  const introduced: Finding[] = [];
  const grown: { entry: E; found: Finding[] }[] = [];
  const shrunk: { entry: E; found: number }[] = [];
  for (const [key, found] of actual) {
    const entry = expected.get(key);
    if (!entry) {
      introduced.push(...found);
      continue;
    }
    if (found.length > entry.count) grown.push({ entry, found });
  }
  for (const [key, entry] of expected) {
    const found = actual.get(key)?.length ?? 0;
    if (found < entry.count) shrunk.push({ entry, found });
  }

  // Stale: an entry no finding matches any more, and an introduced finding that has its
  // base (check|file|purpose|helper|function|context) but a different body digest.
  // A still-matching entry is never stale: an unchanged call does not go bad because a
  // sibling call changed.
  const staleOf = new Map<string, { entry: E; replacedBy: Finding[] }>();
  for (const f of introduced) {
    const base = `${f.check}|${f.file}|${subjectBase(f.subject)}`;
    for (const [key, entry] of expected) {
      if (actual.has(key) || `${entry.check}|${entry.file}|${subjectBase(entry.subject)}` !== base) continue;
      const slot = staleOf.get(key) ?? { entry, replacedBy: [] };
      slot.replacedBy.push(f);
      staleOf.set(key, slot);
    }
  }
  const stale = [...staleOf.values()];
  return { introduced, grown, shrunk, stale, unbaselinable };
}

export interface Finding {
  check: CheckId;
  /** Repo-relative path, as git reports it. */
  file: string;
  /** 1-indexed line in the file as it stands on disk. */
  line: number;
  /**
   * What the baseline matches on. Deliberately NOT the line number: line
   * numbers drift under every neighbouring edit (the card that ordered this
   * gate quoted export/route.ts:34 for a call that now sits at :47), and a
   * baseline keyed on them rots into noise within a day.
   */
  subject: string;
  /** The source line, trimmed, for the operator reading the failure. */
  text: string;
  /**
   * NG-609: callback names whose body could not be resolved in the file, so their body is
   * NOT in `subject`. The gate reports them on every run; it does not fail on them.
   */
  unresolved?: string[];
}

/** Files whose tenant access is fixture work, reported but not judged. */
export function isTestFile(file: string): boolean {
  return /\.(test|spec)\.tsx?$/.test(file) || file.includes('/__tests__/');
}

/**
 * Blanks comments and string literals while preserving line numbering.
 *
 * Necessary, not cosmetic: four of this repo's docstrings *quote* the bug they
 * fixed (`prisma.evidence.findMany({ where: tenantId ? { tenantId } : {} })` in
 * evidence/data.ts is a worked example of the leak). A gate that goes red on
 * its own documentation teaches people to delete the documentation.
 *
 * Template-literal `${…}` returns to code state, so a call interpolated into a
 * string is still seen. A regular-expression literal containing `//` is the
 * known blind spot; `//` preceded by a backslash is therefore not treated as a
 * comment, which covers the `/\/\//` shape.
 */
export function blankNonCode(src: string): string {
  return blankScan(src, false).text;
}

/** The blanked text and the state the scan ended in (`open`: a quote, backtick or `/*`, else null). */
export interface BlankScan {
  text: string;
  open: string | null;
}

/**
 * NG-598: the quote state the file ends in, or null when the file ends in code. A regex literal
 * such as `/'/` opens a string this scanner does not know is a regex, and the rest of the file is then
 * read as text: that is a blind spot, reported as a BLIND finding instead of passing silently.
 */
export function blindSpot(src: string): string | null {
  return blankScan(src, false).open;
}

/**
 * The same state machine, but string and template-literal contents are KEPT and
 * only comments are blanked. CHECK D reads the identity SQL here: it lives in a
 * template literal (which blankNonCode erases), and a comment that names it must
 * still be dropped by position, not by the line it starts on (NG-565 B-2 / B-3).
 */
export function blankComments(src: string): string {
  return blankScan(src, true).text;
}

/** `\uXXXX`, `\u{…}` and `\xXX` escapes, with `\\` consumed first so `\\u0063` stays text. */
const ESCAPE = /\\\\|\\u\{([0-9a-fA-F]{1,8})\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})/g;

/**
 * The decoded scan text, and for every decoded index the raw index it came from.
 * Decoding shortens the text, so a match's position in `text` is mapped back
 * through `rawAt` before it is turned into a line number or compared to an
 * import span (which are both raw-offset facts).
 */
export interface DecodedScan {
  text: string;
  rawAt: number[];
}

/**
 * Decodes string and template escapes for the identity name scan only (N-5).
 * `m['\u0063reateIdentityUserIn']` and `identity_create\u005fuser(` are the same
 * identifiers to the runtime, so they must be the same to the scanner. Each escape
 * becomes the one ASCII character it stands for (a non-printable or non-ASCII code
 * point becomes a space: no identifier can contain it). `\\` is consumed as a pair,
 * so `\\u0063` stays the six characters it is.
 */
export function decodeStringEscapes(src: string): DecodedScan {
  const text: string[] = [];
  const rawAt: number[] = [];
  const plain = (from: number, to: number) => {
    for (let k = from; k < to; k++) {
      text.push(src[k] as string);
      rawAt.push(k);
    }
  };
  let cursor = 0;
  for (const m of src.matchAll(ESCAPE)) {
    const at = m.index ?? 0;
    plain(cursor, at);
    cursor = at + m[0].length;
    if (m[0] === '\\\\') {
      plain(at, cursor);
      continue;
    }
    const code = Number.parseInt(m[1] ?? m[2] ?? m[3] ?? '', 16);
    text.push(code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : ' ');
    rawAt.push(at);
  }
  plain(cursor, src.length);
  return { text: text.join(''), rawAt };
}

/**
 * NG-598: does a `/` at `i` start a regex literal rather than divide? True when the previous
 * significant character cannot end an operand (an operator, an opening bracket, a statement
 * boundary, or a keyword such as `return`). `)`, `]`, identifiers and numbers end an operand, so
 * they divide. `<` and `>` are left out on purpose: they are how JSX closing tags (`</p>`) begin.
 */
function regexAllowedAt(src: string, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && /\s/.test(src[j] as string)) j -= 1;
  if (j < 0) return true;
  const p = src[j] as string;
  // NG-601 B-1: postfix `i++ / 2` and `i-- / 2` end an operand, so the `/` divides.
  if ((p === '+' || p === '-') && src[j - 1] === p) return false;
  const kw = /(^|[^.$\w])(?:return|typeof|case|in|of|void|yield|await|throw|else|do)$/;
  // NG-601 B-4: a `!` right after an operand (`s! / n`) is the TypeScript non-null assertion, so
  // the `/` divides. Prefix `!/re/` (after an operator, a bracket or a keyword) stays a regex.
  if (p === '!') {
    let k = j - 1;
    while (k >= 0 && /\s/.test(src[k] as string)) k -= 1;
    const q = src[k] ?? '';
    if (/[\w$)\]]/.test(q) && !kw.test(src.slice(Math.max(0, k - 11), k + 1))) return false;
  }
  // `}` is not in the list: after a block or an object literal a `/` is read as division. A
  // regex that opens a statement after `}` and holds a quote is then the BLIND finding.
  if ('(,=:[!&|?{;+-*%~^'.includes(p)) return true;
  // `obj.in / 2` is a property, not the keyword.
  return kw.test(src.slice(Math.max(0, j - 11), j + 1));
}

function blankScan(src: string, keepStrings: boolean): BlankScan {
  const out: string[] = [];
  // 'code' | 'line' | 'block' | "'" | '"' | '`'
  const stack: string[] = ['code'];
  let i = 0;

  const top = () => stack[stack.length - 1] as string;
  const push = (s: string) => stack.push(s);
  const pop = () => {
    if (stack.length > 1) stack.pop();
  };
  const emit = (c: string) => out.push(c === '\n' ? '\n' : ' ');
  /**
   * NG-601 B-1: where the open regex began, so a misread can be undone. `/` indexes already
   * rewound are divisions for good, which also bounds the rescan (each `/` rewinds at most once).
   */
  let regexAt = -1;
  let regexOut = 0;
  const division = new Set<number>();

  for (;;) {
    const inRegex = top() === 'regex' || top() === 'regexclass';
    if (inRegex && (i >= src.length || src[i] === '\n')) {
      // A regex literal cannot span a line, so this `/` divided. Rewind to just after it and
      // rescan the rest of the line as code: what the misread hid (a call, a quote) is seen.
      while (top() === 'regex' || top() === 'regexclass') pop();
      out.length = regexOut;
      out.push('/');
      division.add(regexAt);
      i = regexAt + 1;
      continue;
    }
    if (i >= src.length) break;
    const c = src[i] as string;
    const d = src[i + 1];
    const state = top();

    if (state === 'code') {
      if (c === '/' && d === '*') {
        push('block');
        out.push('  ');
        i += 2;
        continue;
      }
      if (c === '/' && d === '/' && src[i - 1] !== '\\') {
        push('line');
        out.push('  ');
        i += 2;
        continue;
      }
      if (c === '\'' || c === '"' || c === '`') {
        push(c);
        out.push(keepStrings ? c : ' ');
        i += 1;
        continue;
      }
      if (c === '}' && stack.length > 1) {
        // Closing a `${ … }` interpolation: back to the template literal.
        pop();
        out.push(' ');
        i += 1;
        continue;
      }
      if (c === '/' && !division.has(i) && regexAllowedAt(src, i)) {
        // NG-598: a regex literal may hold a quote (`/"/g`, `/[",;]/`). Read it as a unit so
        // that quote does not open a string and blind the rest of the file.
        regexAt = i;
        regexOut = out.length;
        push('regex');
        out.push(keepStrings ? c : ' ');
        i += 1;
        continue;
      }
      out.push(c);
      i += 1;
      continue;
    }

    if (state === 'regex' || state === 'regexclass') {
      // A line end (or the file end) here is handled at the top of the loop: rewind. A `\` right
      // before the line end must not swallow it, or the regex would run on into the next line.
      if (c === '\\' && d !== '\n') {
        out.push(keepStrings ? src.slice(i, i + 2) : '  ');
        i += 2;
        continue;
      }
      if (state === 'regex' && c === '[') {
        push('regexclass');
      } else if (state === 'regexclass' && c === ']') {
        pop();
      } else if (state === 'regex' && c === '/') {
        pop();
      }
      out.push(keepStrings ? c : ' ');
      i += 1;
      continue;
    }

    if (state === 'block') {
      if (c === '*' && d === '/') {
        pop();
        out.push('  ');
        i += 2;
        continue;
      }
      emit(c);
      i += 1;
      continue;
    }

    if (state === 'line') {
      if (c === '\n') {
        pop();
        out.push('\n');
        i += 1;
        continue;
      }
      emit(c);
      i += 1;
      continue;
    }

    // Inside a string or template literal.
    if (c === '\\') {
      out.push(keepStrings ? src.slice(i, i + 2) : '  ');
      i += 2;
      continue;
    }
    if (state === '`' && c === '$' && d === '{') {
      push('code');
      out.push(keepStrings ? '${' : '  ');
      i += 2;
      continue;
    }
    if (c === state) {
      pop();
      out.push(keepStrings ? c : ' ');
      i += 1;
      continue;
    }
    out.push(keepStrings ? c : c === '\n' ? '\n' : ' ');
    i += 1;
  }

  // NG-598: ending inside a string, template or block comment is a blind spot (see blindSpot).
  const end = top();
  return { text: out.join(''), open: end === 'code' || end === 'line' ? null : end };
}

/** Prisma's client accessor for a model: `SavedSearch` -> `savedSearch`. */
export function accessorFor(model: string): string {
  return model.charAt(0).toLowerCase() + model.slice(1);
}

/**
 * The models this gate deliberately does not police, and why — printed by the
 * gate so their absence is documented rather than mistaken for a gap in the
 * inventory (TASK-MTSZ0AL4QP2CT §5.3 asked for exactly this).
 */
export interface CatalogueNote {
  model: string;
  accessor: string;
  /** How many `prisma.<accessor>.<op>(` call sites src/** holds today. */
  callSites: number;
  hasTenantColumn: boolean;
  reason: string;
}

const CATALOGUE_REASONS: Record<string, string> = {
  Topic:
    'shared CORDIS catalogue, no tenantId column at all — every tenant reads the same rows ' +
    '(pipeline/actions.ts:98,106). It is in SYSTEM_WIDE, so it never had an RLS policy to bypass.',
  ConceptTemplate:
    'tenantId is String? and null means "platform template"; it is in NULLABLE_TENANT and carries ' +
    'the tenant_or_shared policy, not tenant_isolation. Unlike Topic it DOES have a tenant column, ' +
    'so a read by a client-supplied id alone returned another tenant\'s template — measured, not ' +
    'hypothetical (TASK-MTVTU103F11XJ: tenant A created a ConceptNote against tenant B\'s template). ' +
    'The RLS policy did not stop it because the app role is BYPASSRLS. Fixed by routing every read ' +
    'through src/modules/m2/server/templates.ts, which ANDs the id with OR[tenantId NULL, tenantId]. ' +
    'Still structurally outside this gate, which judges the client rather than the where clause: ' +
    'src/modules/m2/server/templates.test.ts is the gate for this rule.',
  PublicLead:
    'contact request an anonymous visitor leaves on the readiness result screen (TASK-MULR765AR5G0C). ' +
    'The visitor has no account, so the row belongs to no tenant and has no tenantId; it is in ' +
    'SYSTEM_WIDE. NG-175: RLS on with system_scope only, so every access goes through withSystemScope ' +
    "('public-intake' form, 'platform-admin' lists, 'cross-tenant-job' forwarder and purge) and is " +
    'counted under check D. No tenant code path touches it.',
  Document: 'tenantId is String?; in NULLABLE_TENANT.',
  Chunk: 'tenantId is String?; in NULLABLE_TENANT.',
};

/**
 * A CHECK E1 block that is NOT a finding because of K-570148 = A, reported so
 * the exemption is visible on every run rather than silent. Never a baseline
 * entry: the baseline is for bypasses, and a bound transaction is not one.
 */
export interface Exemption {
  check: 'E1';
  file: string;
  /** Line of the `prisma.$transaction(` call. */
  line: number;
  /** Line of the `bindTransactionToTenant(` call inside it. */
  boundAt: number;
  /** How many `tx.<tenant model>` accesses after the bind were exempted. */
  accesses: number;
}

export interface ScanResult {
  findings: Finding[];
  /** Findings that live in fixtures: counted, never judged. */
  testFindings: Finding[];
  /** CHECK E1 blocks exempted by a bind call (K-570148 = A), src/** only. */
  exemptions: Exemption[];
  filesScanned: number;
  /** scripts/*.ts files read for CHECK D only. */
  scriptFilesScanned: number;
  models: string[];
  catalogue: CatalogueNote[];
}

/** A model that is NOT tenant-scoped, with its relations that ARE. */
export interface RelationNote {
  model: string;
  /** relation field name -> tenant-scoped model it points at */
  relations: Map<string, string>;
}

/**
 * CHECK E2's map, read from the generated client's DMMF: for every model
 * outside tenantScopedModels(), the `kind === 'object'` fields whose type is
 * inside it. Keyed by Prisma accessor (`tenant`, `plan`, `user`). Models with
 * no such relation are left out, so a hit on this map is a hit on a policed
 * join. Throws, rather than returning an empty map, when the DMMF does not
 * know a model the schema regex found: that is a stale client, and a gate
 * that silently finds nothing on a stale client is the quiet failure this
 * file exists to prevent — run `pnpm db:generate`.
 */
export function tenantScopedRelations(scoped: ReadonlySet<string> = new Set(tenantScopedModels())): Map<string, RelationNote> {
  const models = Prisma.dmmf.datamodel.models;
  const known = new Set(models.map((m) => m.name));
  for (const name of scoped) {
    if (!known.has(name)) {
      throw new Error(
        `tenant-bypass-scan: model ${name} is in prisma/schema.prisma but not in the generated ` +
          'client\'s DMMF — run `pnpm db:generate` before `pnpm rls:bypass-check`.'
      );
    }
  }
  const out = new Map<string, RelationNote>();
  for (const m of models) {
    if (scoped.has(m.name)) continue;
    const relations = new Map<string, string>();
    for (const f of m.fields) {
      if (f.kind === 'object' && scoped.has(f.type)) relations.set(f.name, f.type);
    }
    if (relations.size > 0) out.set(accessorFor(m.name), { model: m.name, relations });
  }
  return out;
}

/**
 * Git hooks export GIT_DIR (and GIT_INDEX_FILE in a worktree); with those set,
 * git ignores `cwd` and answers from the hook's repository instead. Dropping
 * them makes `cwd` the repository again, which is what scan(cwd) promises.
 */
export const HOOK_GIT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'] as const;

export function gitEnvFor(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const name of HOOK_GIT_VARS) delete out[name];
  return out;
}

/** Tracked files under the given pathspecs; read from the index (see limit 1). */
function gitTracked(cwd: string, pathspecs: string[]): string[] {
  const out = execFileSync('git', ['ls-files', '-z', '--', ...pathspecs], {
    cwd,
    env: gitEnvFor(process.env),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return out.split('\0').filter((f) => f.length > 0);
}

/** `tenantId ? {...} : {...}` where the false branch carries no tenantId. */
const COLLAPSE_TERNARY = /\btenantId\s*\?\s*\{([^{}]*)\}\s*:\s*\{([^{}]*)\}/g;
/**
 * `tenantId: <expr> ?? <expr>` / `|| <expr>`, fallback captured.
 *
 * Parentheses are allowed on the left because the live instance of this shape
 * in the tree is `tenantId: (subscription.metadata?.tenantId as string) ?? ''`
 * — excluding `(` from the left side silently missed it. Braces, commas,
 * semicolons and newlines still stop the match so it cannot run across
 * neighbouring properties.
 */
const FALLBACK_VALUE = /\btenantId\s*:\s*[^,;\n{}]*?(?:\?\?|\|\|)\s*([^,;\n{}]+)/g;
/**
 * Fallbacks that are not a fabricated tenant.
 *
 * `null` / `undefined` are an honest absence on a nullable tenantId column.
 * `PLATFORM_SCOPE_TENANT_ID` is src/lib/llm.ts's *declared* platform scope
 * (`'__platform__'`), whose docstring is explicit that it "is a declared scope,
 * not a stand-in for a tenant we failed to look up" and that its underscore
 * form cannot collide with a real cuid or slug. A named, documented constant is
 * a declaration; a bare string literal in the same position is a guess.
 */
const ALLOWED_FALLBACKS: ReadonlySet<string> = new Set([
  'null',
  'undefined',
  'PLATFORM_SCOPE_TENANT_ID',
]);

/** Any mint of the TenantTx brand. */
const BRAND_CAST = /\bas\s+(?:unknown\s+as\s+)?TenantTx\b/g;

/**
 * Any use of the sanctioned cross-tenant path. `withSystemScopeIn` (NG-126) entered
 * the same sealed scope inside a transaction the caller holds. NG-529 removed it
 * (ADR-0013 §7), but the pattern still matches it: re-adding the helper must not
 * become the mute button CHECK D exists to prevent. `createIdentityUserIn` is NOT
 * counted here yet (REVIEW-NG529-crw5-4 B-1, separate card).
 */
const SYSTEM_SCOPE_CALL = /\bwithSystemScope(?:On|In)?\s*\(/g;
/**
 * The purpose literal, read out of the raw source within a short window of the
 * call — a window rather than the same line because prettier wraps a three-
 * argument call, and `withSystemScopeOn` / `withSystemScopeIn` put a client or a
 * transaction in front of the purpose.
 */
const SYSTEM_SCOPE_PURPOSE = /['"]([a-z][a-z-]*)['"]/;
const KNOWN_PURPOSES: ReadonlySet<string> = new Set([
  'tenant-discovery',
  'subject-scoped',
  'platform-admin',
  'platform-aggregate',
  'cross-tenant-job',
  'public-intake',
  'expert-directory',
  'cookie-consent',
]);
/** Where the path is defined; its own withSystemScope delegation is not a call site. */
const SYSTEM_SCOPE_HOME = 'src/lib/system-scope.ts';
// The identity regexes below are written with a group inside the name, e.g.
// `createIdentity(?:UserIn)`, so this file never contains the literal names it
// counts: CHECK D scans scripts/** and would otherwise flag its own patterns.
/** CHECK D, identity path: a call of the helper that wraps the SQL function (blanked copy). */
const IDENTITY_HELPER = /\bcreateIdentity(?:UserIn)\s*\(/g;
/** Any other mention of the helper's name — a callback, a re-export; a call is counted above. */
const IDENTITY_NAME = /\bcreateIdentity(?:UserIn)\b(?!\s*\()/g;
/** An import clause with a brace list: its names are bindings, not uses (blanked copy). */
const IMPORT_CLAUSE = /\bimport\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{[^}]*\}\s*from\b/g;
/** An aliased binding of the helper, in an import or a re-export (blanked copy). */
const IDENTITY_ALIAS = /\bcreateIdentity(?:UserIn)\s+as\s+[\w$]+/g;
/** The helper's one exempt line in its home file: its declaration, nothing else. */
const IDENTITY_DECLARATION = /^export\s+async\s+function\s+createIdentity(?:UserIn)\s*\(/;
/** CHECK D, identity path: the SQL function called by name (comments blanked, strings kept). */
const IDENTITY_SQL_CALL = /\bidentity_(?:create_)user\s*\(/g;
/** Any occurrence of the SQL name prefix that is not a direct call: built at run time. */
const IDENTITY_SQL_PREFIX = /identity_(?:create_)/g;

/**
 * The name of the innermost NAMED function that contains the offset `at` of the
 * raw source: a function or method declaration, a named function expression, or
 * a `const name = () => …` / `const name = function () {…}`. A call in no named
 * function is `<module>`. Anonymous callbacks do not name themselves: a
 * `withSystemScope(…, (tx) => …)` inside `async function seedUser()` is keyed
 * `seedUser`, which is the name a reviewer reads, and it stays put when the
 * callback body grows or the file gains lines above it (NG-593).
 */
export function enclosingFunctionName(sf: ts.SourceFile, at: number): string {
  let name = '<module>';
  const visit = (node: ts.Node): void => {
    if (at < node.getStart(sf) || at >= node.end) return;
    const own = namedFunctionOf(node);
    if (own) name = own;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return name;
}

function namedFunctionOf(node: ts.Node): string | undefined {
  if (
    (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node)) &&
    node.name &&
    ts.isIdentifier(node.name)
  ) {
    return node.name.text;
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
  ) {
    return node.name.text;
  }
  return undefined;
}

/**
 * NG-592 B-1: the call's `context` argument, read as the string literal that follows
 * the purpose — `withSystemScope(purpose, 'context', cb)` — and nothing else. A
 * template with `${…}`, a variable, or any other expression is `<dynamic>`: the
 * context is then not a name the key can hold, so it is marked as such rather than
 * guessed from text further on. The literal's characters are restricted to names
 * (letters, digits, `.`, `_`, `-`) so a `|` or `#` cannot leak into the key.
 */
const CONTEXT_LITERAL_AFTER_PURPOSE = /^\s*,\s*'([\w.\-]+)'\s*,|^\s*,\s*"([\w.\-]+)"\s*,/;
function contextAfterPurpose(window: string, purposeMatch: RegExpExecArray | null): string {
  if (!purposeMatch) return '<dynamic>';
  const after = window.slice((purposeMatch.index ?? 0) + purposeMatch[0].length);
  const literal = CONTEXT_LITERAL_AFTER_PURPOSE.exec(after);
  return literal ? (literal[1] ?? literal[2] ?? '<dynamic>') : '<dynamic>';
}

/**
 * NG-592 review round 2 (B-1 / B-4): a short digest of the call's whole argument
 * list — the callback body included. The key used to hold only the purpose, helper,
 * function and context literal, so a body change under the same literal stayed
 * green. The digest closes that. It is taken over TOKENS, not characters: comments
 * and whitespace are trivia and drop out, so a line shift, a reflowed argument list
 * or a prettier-added trailing comma keeps the digest; a string literal is one token
 * and keeps its exact text (`'a  b'` is not `'a b'`); a changed address, query or
 * callee changes it, and the old entry goes stale. `raw` is the file as written,
 * `code` has strings and comments blanked (length preserved) so a paren inside a
 * literal cannot close the call early. `open` is the offset of the call's `(`.
 */
export function callArgsDigest(raw: string, code: string, open: number): string {
  const close = closingParen(code, open);
  return tokenDigest(raw.slice(open, close < 0 ? raw.length : close + 1));
}

/**
 * NG-609: the digest of a token list (16 hex). Shared by the argument list and by a
 * resolved callback body. Trivia (comments, whitespace) is dropped by the scanner.
 */
function tokenDigest(text: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const tokens: string[] = [];
  const kinds: ts.SyntaxKind[] = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    tokens.push(scanner.getTokenText());
    kinds.push(kind);
  }
  const closers: ReadonlySet<ts.SyntaxKind> = new Set([
    ts.SyntaxKind.CloseParenToken,
    ts.SyntaxKind.CloseBracketToken,
    ts.SyntaxKind.CloseBraceToken,
  ]);
  // A trailing comma before a closer is formatting (prettier adds it), not meaning.
  const kept = tokens.filter(
    (_, i) => !(kinds[i] === ts.SyntaxKind.CommaToken && closers.has(kinds[i + 1] ?? ts.SyntaxKind.EndOfFileToken))
  );
  // 16 hex (64 bits), NG-592 round 4 (Bulgu 2): 48 bits left a deliberate second
  // preimage of a body under an old digest within reach. The 12-hex prefix is unchanged.
  return createHash('sha256').update(kept.join(' ')).digest('hex').slice(0, 16);
}

/**
 * NG-609: the callback of a `withSystemScope(purpose, context, fn)` call. When `fn` is a
 * NAME (`withSystemScope(…, 'x', alertEnabledSearches)`, `withSystemScope(…, cb)` inside a
 * wrapper), its body is not in the call's argument list, so the key could not see it. The
 * name is resolved in the same file: a function declaration or a function-valued const is
 * its own body; a parameter is resolved through the same-file calls of the function that
 * owns it. Bodies named inside a resolved body are followed too (depth 4). A name that
 * resolves to nothing (an import, a value, an export whose callers live in other files)
 * is UNRESOLVED: it is reported, never silently digested as if it were inline.
 * Calls whose callback is an inline function (the common case) add nothing and keep
 * their digest unchanged.
 */
export interface CallbackRefs {
  digests: string[];
  unresolved: string[];
}

const MAX_REF_DEPTH = 4;

export function callbackRefs(sf: ts.SourceFile, raw: string, open: number): CallbackRefs {
  const out: CallbackRefs = { digests: [], unresolved: [] };
  const call = callAt(sf, open);
  // `withSystemScope(purpose, context, fn)` but `withSystemScopeOn(db, purpose, context, fn)`:
  // the explicit client makes the callback the fourth argument.
  const onForm = call !== undefined && /withSystemScope(?:On|In)$/.test(call.expression.getText(sf));
  const cb = call?.arguments[onForm ? 3 : 2];
  if (!cb) return out;
  if (isFnLikeNode(cb)) return out;
  if (ts.isIdentifier(cb)) {
    resolveRef(sf, raw, cb, 0, new Set<ts.Node>(), out);
  } else {
    out.unresolved.push(cb.getText(sf).slice(0, 80));
  }
  return out;
}

/** The base digest with resolved bodies folded in; unchanged when there are none. */
export function withRefDigests(base: string, digests: readonly string[]): string {
  if (digests.length === 0) return base;
  return createHash('sha256').update([base, ...digests].join('|')).digest('hex').slice(0, 16);
}

type FnLikeNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;

function isFnLikeNode(n: ts.Node): n is FnLikeNode {
  return ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n);
}

/** The innermost call whose argument list opens at `open`. */
function callAt(sf: ts.SourceFile, open: number): ts.CallExpression | undefined {
  let found: ts.CallExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (open < node.getStart(sf) || open >= node.end) return;
    if (ts.isCallExpression(node) && node.expression.end <= open) found = node;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return found;
}

/** The innermost tagged template (`tag\`…\``) that contains `pos`, or undefined. */
function taggedTemplateAt(sf: ts.SourceFile, pos: number): ts.TaggedTemplateExpression | undefined {
  let found: ts.TaggedTemplateExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (pos < node.getStart(sf) || pos >= node.end) return;
    if (ts.isTaggedTemplateExpression(node)) found = node;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return found;
}

/** SQL comments, string literals and quoted names: the runs where whitespace is not layout. */
const SQL_VERBATIM = /--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"/g;

/**
 * NG-609: a digest of SQL-like text with whitespace runs collapsed (a reflow keeps it).
 * NG-616: whitespace inside a literal or a quoted name is part of the value and is kept.
 * Comments are matched too, so an apostrophe in one cannot open a literal.
 */
function textDigest(text: string): string {
  let out = '';
  let last = 0;
  for (const m of text.matchAll(SQL_VERBATIM)) {
    out += text.slice(last, m.index).replace(/\s+/g, ' ') + m[0];
    last = m.index + m[0].length;
  }
  out += text.slice(last).replace(/\s+/g, ' ');
  return createHash('sha256').update(out.trim()).digest('hex').slice(0, 16);
}

/**
 * NG-616: names are bound by TypeScript's own scope rules, over this one file (no lib, no
 * imports). Matching by text took the first declaration with the name anywhere in the file,
 * so a parameter or an inner function that shares a name was digested as the wrong body.
 */
const checkers = new WeakMap<ts.SourceFile, ts.TypeChecker>();

function checkerOf(sf: ts.SourceFile): ts.TypeChecker {
  const cached = checkers.get(sf);
  if (cached) return cached;
  const host: ts.CompilerHost = {
    getSourceFile: (name) => (name === sf.fileName ? sf : undefined),
    getDefaultLibFileName: () => 'lib.d.ts',
    writeFile: () => undefined,
    getCurrentDirectory: () => '',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => name === sf.fileName,
    readFile: () => undefined,
  };
  const options: ts.CompilerOptions = {
    noLib: true,
    noResolve: true,
    types: [],
    allowJs: true,
    target: ts.ScriptTarget.Latest,
  };
  const checker = ts.createProgram([sf.fileName], options, host).getTypeChecker();
  checkers.set(sf, checker);
  return checker;
}

/** The declarations the identifier refers to at its own position; none for a global or a typo. */
function declarationsOf(sf: ts.SourceFile, id: ts.Identifier): readonly ts.Declaration[] {
  const checker = checkerOf(sf);
  const symbol = ts.isShorthandPropertyAssignment(id.parent)
    ? checker.getShorthandAssignmentValueSymbol(id.parent)
    : checker.getSymbolAtLocation(id);
  return symbol?.declarations ?? [];
}

/** The function a declaration declares (`function f`, `const f = () => …`), if it does. */
function fnOfDeclaration(decl: ts.Declaration): FnLikeNode | undefined {
  if (ts.isFunctionDeclaration(decl)) return decl;
  if (ts.isVariableDeclaration(decl) && decl.initializer && isFnLikeNode(decl.initializer)) return decl.initializer;
  return undefined;
}

/** Can another file call what `name` declares: `export` on it, or a later `export { … }`. */
function isExported(sf: ts.SourceFile, name: ts.Identifier): boolean {
  const checker = checkerOf(sf);
  const moduleSymbol = checker.getSymbolAtLocation(sf);
  if (!moduleSymbol) return false;
  return checker.getExportsOfModule(moduleSymbol).some((exported) => {
    const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    return target.declarations?.some((d) => ts.getNameOfDeclaration(d) === name) ?? false;
  });
}

/** The name node a function-like node is known by in this file, if it has one. */
function nameOfFn(fn: FnLikeNode): ts.Identifier | undefined {
  if (ts.isFunctionDeclaration(fn)) return fn.name;
  // `const f = () => …` and `const f = options.g ?? (() => …)` (the default of an injectable).
  let child: ts.Node = fn;
  let parent: ts.Node | undefined = fn.parent;
  while (
    parent &&
    (ts.isParenthesizedExpression(parent) ||
      (ts.isBinaryExpression(parent) &&
        (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          parent.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
        parent.right === child))
  ) {
    child = parent;
    parent = parent.parent;
  }
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) && parent.initializer === child) {
    return parent.name;
  }
  return undefined;
}

function resolveRef(
  sf: ts.SourceFile,
  raw: string,
  id: ts.Identifier,
  depth: number,
  seen: Set<ts.Node>,
  out: CallbackRefs
): void {
  const name = id.text;
  if (depth > MAX_REF_DEPTH) {
    out.unresolved.push(`${name} (depth)`);
    return;
  }
  const decls = declarationsOf(sf, id);
  const fns = decls.map(fnOfDeclaration).filter((fn) => fn !== undefined);
  if (fns.length > 0) {
    // Overload signatures and a redeclared `var` have several: each one counts.
    for (const fn of fns) {
      if (seen.has(fn)) continue;
      seen.add(fn);
      out.digests.push(tokenDigest(raw.slice(fn.getStart(sf), fn.end)));
      followBodyRefs(sf, raw, fn, depth, seen, out);
    }
    if (fns.length < decls.length) out.unresolved.push(name);
    return;
  }
  // A parameter: resolve through the same-file calls of the function that owns it.
  const param = decls.find((d) => ts.isParameter(d));
  const owner = param?.parent;
  const ownerName = owner && isFnLikeNode(owner) ? nameOfFn(owner) : undefined;
  if (!param || !owner || !ownerName || isExported(sf, ownerName)) {
    out.unresolved.push(name);
    return;
  }
  const index = owner.parameters.indexOf(param);
  const callers: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === ownerName.text &&
      declarationsOf(sf, node.expression).some((d) => ts.getNameOfDeclaration(d) === ownerName)
    ) {
      const arg = node.arguments[index];
      if (arg) callers.push(arg);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  if (callers.length === 0) {
    out.unresolved.push(name);
    return;
  }
  for (const arg of callers) {
    if (isFnLikeNode(arg)) {
      out.digests.push(tokenDigest(raw.slice(arg.getStart(sf), arg.end)));
      followBodyRefs(sf, raw, arg, depth, seen, out);
    } else if (ts.isIdentifier(arg)) {
      resolveRef(sf, raw, arg, depth + 1, seen, out);
    } else {
      // `obj.method`, `a ? b : c`, `f.bind(…)`, `wrap(f)`: the text is in the key, the body is not.
      out.digests.push(tokenDigest(raw.slice(arg.getStart(sf), arg.end)));
      out.unresolved.push(arg.getText(sf).slice(0, 80));
    }
  }
}

/** Same-file functions named inside a resolved body are part of it (one level per step). */
function followBodyRefs(
  sf: ts.SourceFile,
  raw: string,
  body: ts.Node,
  depth: number,
  seen: Set<ts.Node>,
  out: CallbackRefs
): void {
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && declarationsOf(sf, node).some((d) => fnOfDeclaration(d))) {
      resolveRef(sf, raw, node, depth + 1, seen, out);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(body, visit);
}

/** The key without its body digest: the part that names WHAT is called and WHERE. */
export function subjectBase(subject: string): string {
  return subject.replace(/~[0-9a-f]{16}$/, '');
}

/**
 * NG-609: `--prune`, as a pure function. An entry measured above what the tree holds
 * is lowered to that count; an entry that reaches zero is REMOVED and returned in
 * `removed`, so the caller can say that a changed body needs a new reason. Pruning
 * never creates an entry and never carries a reason over.
 */
export function pruneBaselineEntries<E extends BaselineKey & { count: number }>(
  entries: readonly E[],
  shrunk: ReadonlyArray<{ entry: BaselineKey; found: number }>
): { entries: E[]; removed: E[] } {
  const found = new Map(shrunk.map((s) => [baselineKeyOf(s.entry), s.found]));
  const kept: E[] = [];
  const removed: E[] = [];
  for (const e of entries) {
    const next = found.get(baselineKeyOf(e)) ?? e.count;
    if (next > 0) kept.push({ ...e, count: next });
    else removed.push(e);
  }
  return { entries: kept, removed };
}

/**
 * NG-609: the lines `--prune` prints for entries it deleted. Empty when none were deleted.
 * A deleted entry whose call was replaced by a changed body leaves a NEW key with no
 * reason, so the operator is told to write one by hand.
 */
export function pruneRemovalNote(removed: readonly BaselineKey[]): string[] {
  if (removed.length === 0) return [];
  return [
    `Removed ${removed.length} entr${removed.length === 1 ? 'y' : 'ies'} at count 0:`,
    ...removed.map((r) => `  ${baselineKeyOf(r)}`),
    '  note: yeni anahtar için gerekçe yazılmalı. If a removed call was replaced by a changed',
    '  body, the new key needs a reason written by hand (kind "system-scope"). --prune never',
    '  creates an entry and never carries a reason over.',
  ];
}

/**
 * CHECK D for one file: every sanctioned cross-tenant write or read, counted.
 * Whole-file, because the purpose can sit on the next line. Pure over the text
 * it is given, so the fixture tests can drive it without a repository.
 */
export function sanctionedEscapeFindings(file: string, raw: string, codeLines: readonly string[]): Finding[] {
  const out: Finding[] = [];
  const rawLines = raw.split('\n');
  const blanked = codeLines.join('\n');
  const textAt = (line: number) => (rawLines[line - 1] ?? '').trim();
  const isHome = file === SYSTEM_SCOPE_HOME;
  const sourceFile = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true);
  // NG-593: a call is keyed by WHAT it is and WHERE it sits by name, never by
  // line. The enclosing named function is read from the AST, so a line shift
  // above the call is invisible to the key and moving the call into another
  // function is a new key. Offsets from the blanked copy and from the decoded
  // copy both map 1:1 onto `raw` (blanking and decoding both preserve length
  // only up to the rawAt map, handled at each use below).
  const fnAt = (rawAt: number) => enclosingFunctionName(sourceFile, rawAt);
  const commentsRaw = blankComments(raw);

  // The home file's own withSystemScope delegation is not a call site (as before).
  for (const m of isHome ? [] : blanked.matchAll(SYSTEM_SCOPE_CALL)) {
    const at = m.index ?? 0;
    const line = lineOf(blanked, at);
    // The window starts at the same offset in the raw text: blankNonCode
    // preserves length byte for byte, which is what makes this sound.
    const window = raw.slice(at, at + 200);
    const purposeMatch = SYSTEM_SCOPE_PURPOSE.exec(window);
    const found = purposeMatch?.[1];
    const purpose = found && KNOWN_PURPOSES.has(found) ? found : 'unreadable-purpose';
    const helper = (m[0] ?? '').replace(/\s*\($/, '');
    const context = contextAfterPurpose(window, purposeMatch);
    // The `(` closing the match is the call's own open paren (the pattern ends in `\(`).
    const open = at + m[0].length - 1;
    // NG-609: a callback passed by NAME contributes its resolved body (see callbackRefs).
    const refs = callbackRefs(sourceFile, raw, open);
    const digest = withRefDigests(callArgsDigest(raw, blanked, open), refs.digests);
    out.push({
      check: 'D',
      file,
      line,
      subject: `system-scope:${purpose}/${helper}@${fnAt(at)}#${context}~${digest}`,
      text: textAt(line),
      ...(refs.unresolved.length > 0 ? { unresolved: refs.unresolved } : {}),
    });
  }

  // The helper's name is read with string contents KEPT and only comments blanked
  // (N-1): a bracket read of the name and a plain string holding it are references,
  // not invisible. Written with the group form, as above, so this file never holds the
  // literal name outside a regex. Lengths match `blanked`, so `importSpans` still line up.
  // N-5: escapes are decoded AFTER comment blanking, never before. Decoding first
  // would let `'\x2f\x2f'` manufacture a `//` that blankComments then reads as a
  // comment, blanking the code after it. Length is preserved, so lines still match.
  const scan = decodeStringEscapes(commentsRaw);
  const commentsOnly = scan.text;
  // Line numbers come from the raw-length copy: decoding moved the offsets, the newlines did not move.
  const lineAt = (at: number) => lineOf(commentsRaw, scan.rawAt[at] ?? 0);

  // Helper calls. The home file's declaration line is the one exempt line (B-4).
  // NG-608: the key carries the argument-list digest, as CHECK D does for withSystemScope,
  // so a changed address or body under an unchanged function is a new key (red).
  for (const m of commentsOnly.matchAll(IDENTITY_HELPER)) {
    const line = lineAt(m.index ?? 0);
    if (isHome && IDENTITY_DECLARATION.test(textAt(line))) continue;
    const at = scan.rawAt[m.index ?? 0] ?? 0;
    const open = scan.rawAt[(m.index ?? 0) + m[0].length - 1] ?? 0;
    const digest = callArgsDigest(raw, blanked, open);
    const subject = `identity-create:helper@${fnAt(at)}~${digest}`;
    out.push({ check: 'D', file, line, subject, text: textAt(line) });
  }

  // Non-call uses of the helper's name, outside import clauses (B-1 / reference).
  const importSpans = [...blanked.matchAll(IMPORT_CLAUSE)].map((m) => {
    const start = m.index ?? 0;
    return [start, start + m[0].length] as const;
  });
  const inImportClause = (at: number) => importSpans.some(([s, e]) => at >= s && at < e);
  for (const m of commentsOnly.matchAll(IDENTITY_NAME)) {
    const at = m.index ?? 0;
    if (inImportClause(scan.rawAt[at] ?? 0)) continue;
    const line = lineAt(at);
    out.push({ check: 'D', file, line, subject: 'identity-create:reference', text: textAt(line) });
  }

  // An aliased binding hides the helper's name from every other rule: always a finding (B-1).
  for (const m of commentsOnly.matchAll(IDENTITY_ALIAS)) {
    const line = lineAt(m.index ?? 0);
    out.push({ check: 'D', file, line, subject: 'identity-create:alias', text: textAt(line) });
  }

  // The SQL function. Read from the comment-blanked text as a whole, so a name split
  // over a line break still matches (B-2); a comment is blanked by position (B-2).
  const sqlText = commentsOnly;
  const directCalls = new Set<number>();
  // NG-608: the SQL call's argument list is digested too. `code` keeps the string
  // literal (the SQL text lives in one), comments blanked, so the parens are the SQL's.
  for (const m of sqlText.matchAll(IDENTITY_SQL_CALL)) {
    const at = m.index ?? 0;
    directCalls.add(at);
    const line = lineAt(at);
    const rawAt = scan.rawAt[at] ?? 0;
    const open = scan.rawAt[at + m[0].length - 1] ?? 0;
    // NG-609 (N-2): the SQL text is the whole tagged template (`$queryRaw\`…\``), not only
    // the call's parentheses: a change to the statement outside them changes the key.
    // Whitespace runs collapse, so a reflow or a line shift does not.
    const tpl = taggedTemplateAt(sourceFile, rawAt);
    const digest = tpl
      ? textDigest(commentsRaw.slice(tpl.template.getStart(sourceFile), tpl.template.end))
      : callArgsDigest(raw, commentsRaw, open);
    const subject = `identity-create:sql@${fnAt(rawAt)}~${digest}`;
    out.push({ check: 'D', file, line, subject, text: textAt(line) });
  }
  // Any other use of the prefix is a name built at run time (B-3).
  for (const m of sqlText.matchAll(IDENTITY_SQL_PREFIX)) {
    const at = m.index ?? 0;
    if (directCalls.has(at)) continue;
    const line = lineAt(at);
    out.push({ check: 'D', file, line, subject: 'identity-create:sql-dynamic', text: textAt(line) });
  }

  return out;
}

/**
 * CHECK E1: a transaction opened on the singleton — or on a variable that falls
 * back to it — hence outside every scope. Built per file from the same receiver
 * list E2 uses (see SINGLETON_FALLBACK).
 */
function bareTransaction(receivers: readonly string[]): RegExp {
  return new RegExp(`(?<![\\w$])(?:${receivers.map(escapeRegExp).join('|')})\\.\\$transaction\\s*\\(`, 'g');
}
/**
 * The K-570148 = A exemption: the block binds itself the way withTenantOn does.
 * Matched with the callback's parameter as the first argument, so a bind of
 * some other connection inside the block is not one.
 */
function bindCall(cb: string): RegExp {
  return new RegExp(`\\bbindTransactionToTenant\\s*\\(\\s*${escapeRegExp(cb)}\\s*,`, 'g');
}
/**
 * An identifier may contain `$`, which is a regex metacharacter — and `\\b` does
 * not see a boundary before it, so the receiver regexes use a lookbehind.
 */
function escapeRegExp(s: string): string {
  return s.replace(/[$\\^.*+?()[\]{}|]/g, '\\$&');
}
/**
 * The callback's parameter, read from the start of the block: `(tx) =>`,
 * `async (client) =>`, `tx =>`, `async function (tx)`. `tx` when unreadable —
 * the array form `$transaction([prisma.x.op()])` has no parameter and its
 * `prisma.` accessors are CHECK A's already.
 */
const CALLBACK_PARAM = /^\s*(?:async\s*)?(?:function\s*)?\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*(?:=>|\{)/;
/** Reads whose argument body can name a relation. Writes carry data, not joins. */
const READ_OPS: ReadonlySet<string> = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
]);
/**
 * A variable that falls back to the singleton: `const db = client ?? prisma`.
 * Every read through it is on the bare path whenever the caller omitted the
 * client, and nothing at the read site says which it was — so the read is
 * judged as if it were `prisma.`, because sometimes it is.
 */
const SINGLETON_FALLBACK = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*?\?\?\s*prisma\b/g;

/**
 * Index of the `)` that closes the `(` at `open`, counting parentheses only —
 * strings and comments are already blanked, and braces inside a call are
 * balanced on their own. -1 when the file ends first (a regex literal holding
 * a lone parenthesis is the one way that happens); the block is then not
 * judged rather than guessed at.
 */
export function closingParen(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    const c = code[i];
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function lineOf(code: string, offset: number): number {
  return code.slice(0, offset).split('\n').length;
}

/**
 * Offset, inside a bare `$transaction(` block, of the first
 * `bindTransactionToTenant(<cb>, …)` that is a top-level statement of the
 * callback body; -1 when there is none. Top level means brace depth exactly
 * one (the body's own braces, nothing nested) and, once trailing whitespace
 * and an `await` are stripped, the previous character is `{`, `;` or `}` — a
 * statement boundary. `if (x) await bind(tx, …)` fails on the boundary,
 * `if (x) { await bind(tx, …) }` fails on the depth, and so does a bind inside
 * a nested arrow function. Exported for the fixture tests.
 */
export function qualifyingBindAt(block: string, cb: string): number {
  for (const m of block.matchAll(bindCall(cb))) {
    const at = m.index ?? 0;
    const head = block.slice(0, at);
    let depth = 0;
    for (const c of head) {
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
    }
    if (depth !== 1) continue;
    const boundary = head.replace(/\s+$/, '').replace(/\bawait$/, '').replace(/\s+$/, '').slice(-1);
    if (boundary === '' || !'{;}'.includes(boundary)) continue;
    return at;
  }
  return -1;
}

/**
 * The tenant-scoped relations a read's argument body names, as property keys
 * (`users: true`, `subscription: {`, `assignments: {`). Sorted, so the baseline
 * subject is stable under reordering.
 */
function relationsNamed(args: string, note: RelationNote): string[] {
  const hit: string[] = [];
  for (const field of note.relations.keys()) {
    if (new RegExp(`(?:^|[^\\w$.])${field}\\s*:`).test(args)) hit.push(field);
  }
  return hit.sort();
}

export function scan(cwd = process.cwd()): ScanResult {
  const models = tenantScopedModels();
  const accessors = new Map<string, string>();
  for (const m of models) accessors.set(accessorFor(m), m);
  const relations = tenantScopedRelations(new Set(models));

  const files = gitTracked(cwd, ['src/*.ts', 'src/*.tsx']);
  // CHECK D only (see the header, limit 2): operator scripts and the Prisma seed
  // scripts are read for the sanctioned escapes and nothing else. prisma/*.ts was
  // outside the gate until NG-592: its seeders call withSystemScope too, and a
  // seeder is an operator path exactly like scripts/.
  const scriptFiles = gitTracked(cwd, ['scripts/*.ts', 'prisma/*.ts']);
  const findings: Finding[] = [];
  const testFindings: Finding[] = [];
  const exemptions: Exemption[] = [];
  /**
   * Seeded at zero for every model that has a written reason, because the note
   * is documentation of an absence and a counter that only grows when a call
   * site exists cannot report one. TASK-MTVTU103F11XJ took `ConceptTemplate`
   * from five bare call sites to none — and with a Map that only gained entries
   * on a match, the table and its recorded reason vanished from the report
   * entirely, which is the opposite of what §5.3 asked the note to do.
   */
  const catalogueCounts = new Map<string, number>(
    Object.keys(CATALOGUE_REASONS).map((model) => [model, 0])
  );

  for (const file of files) {
    const raw = readFileSync(resolve(cwd, file), 'utf8');
    const rawLines = raw.split('\n');
    const fileScan = blankScan(raw, false);
    const codeLines = fileScan.text.split('\n');
    const sink = isTestFile(file) ? testFindings : findings;
    // NG-598: a file that ends inside a string/template/comment was not scanned past that point.
    // Fail closed: a finding, never a silent pass (the baseline cannot excuse it).
    if (fileScan.open !== null) {
      sink.push({
        check: 'BLIND',
        file,
        line: rawLines.length,
        subject: `blind:${fileScan.open}`,
        text: (rawLines[rawLines.length - 1] ?? '').trim(),
      });
    }

    codeLines.forEach((code, idx) => {
      const line = idx + 1;
      const text = (rawLines[idx] ?? '').trim();

      // CHECK A — plus the catalogue tally, from the same pass.
      for (const m of code.matchAll(/\bprisma\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\s*\(/g)) {
        const accessor = m[1] as string;
        const model = accessors.get(accessor);
        if (model) {
          // Subject carries the operation as well as the model so the baseline
          // can hold "two of these three calls are by design and the third is
          // debt" — which is exactly the shape lifetime-licence.ts has.
          sink.push({ check: 'A', file, line, subject: `${accessor}.${m[2]}`, text });
          continue;
        }
        const capitalised = accessor.charAt(0).toUpperCase() + accessor.slice(1);
        if (SYSTEM_WIDE.has(capitalised) || NULLABLE_TENANT.has(capitalised)) {
          catalogueCounts.set(capitalised, (catalogueCounts.get(capitalised) ?? 0) + 1);
        }
      }

      // CHECK B1 — the collapse. Only when the false branch drops tenantId.
      for (const m of code.matchAll(COLLAPSE_TERNARY)) {
        const falseBranch = m[2] ?? '';
        if (/\btenantId\b/.test(falseBranch)) continue;
        sink.push({ check: 'B1', file, line, subject: 'tenantId-collapse-ternary', text });
      }

      // CHECK B2 — the invented tenant. `?? null` / `?? undefined` is honest absence.
      for (const m of code.matchAll(FALLBACK_VALUE)) {
        const fallback = (m[1] ?? '').trim();
        if (ALLOWED_FALLBACKS.has(fallback)) continue;
        sink.push({ check: 'B2', file, line, subject: 'tenantId-fallback', text });
      }

      // CHECK C — a brand mint outside the one place that earns it.
      if (file !== 'src/lib/db.ts') {
        for (const _m of code.matchAll(BRAND_CAST)) {
          void _m;
          sink.push({ check: 'C', file, line, subject: 'tenanttx-brand-cast', text });
        }
      }
    });

    // CHECK D — whole-file, because the purpose can sit on the next line.
    sink.push(...sanctionedEscapeFindings(file, raw, codeLines));

    // CHECK E — whole-file, because a transaction block and a wrapped include
    // both span lines. Works on the blanked copy throughout; offsets map 1:1
    // onto the raw text, so the quoted line is the real one.
    const blanked = codeLines.join('\n');
    const push = (check: 'E1' | 'E2', at: number, subject: string) => {
      const line = lineOf(blanked, at);
      sink.push({ check, file, line, subject, text: (rawLines[line - 1] ?? '').trim() });
    };
    /** E2 on one read: the relations its argument body names, or nothing. */
    const judgeRead = (accessor: string, op: string, openParen: number, at: number) => {
      const note = relations.get(accessor);
      if (!note || !READ_OPS.has(op)) return;
      const close = closingParen(blanked, openParen);
      if (close < 0) return;
      const named = relationsNamed(blanked.slice(openParen + 1, close), note);
      if (named.length > 0) push('E2', at, `${accessor}.${op}->${named.join(',')}`);
    };

    // The bare receivers: the singleton and anything that falls back to it.
    const receivers = ['prisma'];
    for (const f of blanked.matchAll(SINGLETON_FALLBACK)) receivers.push(f[1] as string);

    // E1 — and E2 on the bare callback's non-scoped reads.
    for (const m of blanked.matchAll(bareTransaction(receivers))) {
      const open = (m.index ?? 0) + m[0].length - 1;
      const close = closingParen(blanked, open);
      if (close < 0) continue;
      const block = blanked.slice(open + 1, close);
      const cb = CALLBACK_PARAM.exec(block)?.[1] ?? 'tx';
      const bindAt = qualifyingBindAt(block, cb);
      let exempted = 0;
      const access = new RegExp(`\\b${cb}\\.([A-Za-z0-9_]+)\\.([A-Za-z0-9_]+)\\s*\\(`, 'g');
      for (const a of block.matchAll(access)) {
        const rel = a.index ?? 0;
        const at = open + 1 + rel;
        const accessor = a[1] as string;
        const op = a[2] as string;
        if (accessors.has(accessor)) {
          // After the bind the transaction carries app.tenant_id (K-570148 = A).
          if (bindAt >= 0 && rel > bindAt) exempted += 1;
          else push('E1', at, `${cb}.${accessor}.${op}`);
          continue;
        }
        if (bindAt >= 0 && rel > bindAt) continue;
        judgeRead(accessor, op, at + a[0].length - 1, at);
      }
      if (bindAt >= 0 && exempted > 0 && sink === findings) {
        exemptions.push({
          check: 'E1',
          file,
          line: lineOf(blanked, m.index ?? 0),
          boundAt: lineOf(blanked, open + 1 + bindAt),
          accesses: exempted,
        });
      }
    }

    // E2 — on the same receivers.
    const read = new RegExp(
      `(?<![\\w$])(?:${receivers.map(escapeRegExp).join('|')})\\.([A-Za-z0-9_]+)\\.([A-Za-z0-9_]+)\\s*\\(`,
      'g'
    );
    for (const r of blanked.matchAll(read)) {
      const at = r.index ?? 0;
      judgeRead(r[1] as string, r[2] as string, at + r[0].length - 1, at);
    }
  }

  for (const file of scriptFiles) {
    const raw = readFileSync(resolve(cwd, file), 'utf8');
    const sink = isTestFile(file) ? testFindings : findings;
    sink.push(...sanctionedEscapeFindings(file, raw, blankNonCode(raw).split('\n')));
  }

  const catalogue: CatalogueNote[] = [...catalogueCounts.entries()]
    .map(([model, callSites]) => ({
      model,
      accessor: accessorFor(model),
      callSites,
      hasTenantColumn: NULLABLE_TENANT.has(model),
      reason: CATALOGUE_REASONS[model] ?? (SYSTEM_WIDE.has(model)
        ? 'in SYSTEM_WIDE: no tenantId column, no policy expected.'
        : 'in NULLABLE_TENANT: tenantId is optional, covered by the shared policy.'),
    }))
    .sort((a, b) => b.callSites - a.callSites);

  return { findings, testFindings, exemptions, filesScanned: files.length, scriptFilesScanned: scriptFiles.length, models, catalogue };
}
