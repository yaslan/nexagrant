import { describe, expect, test } from 'vitest';
import {
  blankNonCode,
  pruneBaselineEntries,
  pruneRemovalNote,
  sanctionedEscapeFindings,
  type BaselineKey,
} from '../scripts/tenant-bypass-scan';

/**
 * NG-609. The CHECK D key now folds in the body of a callback passed BY NAME to
 * withSystemScope (same file: a declaration, or a parameter resolved through its same-file
 * callers), and the identity SQL key covers the whole tagged template. Each rule is pinned
 * from both sides: a body change must change the key (red), a line shift must not (green).
 * An unresolvable name is reported in `unresolved`, never digested silently.
 */

const FILE = 'src/lib/fixture-named-callback.ts';

const findingsOf = (source: string, file = FILE) =>
  sanctionedEscapeFindings(file, source, blankNonCode(source).split('\n'));
const subjectsOf = (source: string, file = FILE): string[] => findingsOf(source, file).map((f) => f.subject);
const shift = (source: string): string => `\n\n// moved\n${source}`;

/** alerts-daily.ts shape: a named fetcher passed to withSystemScope. */
const NAMED = (where: string): string =>
  [
    'export async function enabledSearches(tx) {',
    `  return tx.savedSearch.findMany({ where: { ${where} } });`,
    '}',
    '',
    'export async function alertsJob() {',
    "  return await withSystemScope('cross-tenant-job', 'alerts-daily.enabledSearches', enabledSearches);",
    '}',
    '',
  ].join('\n');

/** blog.ts shape: a wrapper whose callback is a PARAMETER; the bodies live at its callers. */
const WRAPPED = (body: string): string =>
  [
    'function adminWrite(context, callback) {',
    "  return withSystemScope('platform-admin', `admin-blog.${context}`, callback);",
    '}',
    '',
    'export async function create() {',
    "  return adminWrite('create', async (tx) => tx.blogPost.create({ data: { title: '" + body + "' } }));",
    '}',
    '',
  ].join('\n');

/** email-outbox.ts shape: an injectable with a default arrow, its `cb` parameter passed on. */
const INJECTABLE = (body: string): string =>
  [
    'export async function sendEmails(options) {',
    '  const systemScope =',
    "    options.systemScope ?? ((cb) => withSystemScope('cross-tenant-job', 'notification-email-outbox.pending', cb));",
    `  const recipients = await systemScope((tx) => tx.outbox.findMany({ where: { mode: '${body}' } }));`,
    '  return recipients;',
    '}',
    '',
  ].join('\n');

/** withSystemScopeOn takes the client first, so its callback is the fourth argument. */
const ON_FORM = (where: string): string =>
  [
    'async function queryStuck(tx) {',
    `  return tx.lead.findMany({ where: { ${where} } });`,
    '}',
    'export async function stuckList(db) {',
    "  return withSystemScopeOn(db, 'platform-admin', 'stuck-leads.list', queryStuck);",
    '}',
    '',
  ].join('\n');

/** An imported callback: its body is in another file and cannot be digested here. */
const IMPORTED = [
  "import { lastCount } from './counter';",
  'export async function seats(db) {',
  "  return withSystemScopeOn(db, 'platform-aggregate', 'expert-prereg.seats', lastCount);",
  '}',
  '',
].join('\n');

/** SQL shape: the statement is the whole tagged template, the call is inside it. */
const SQL = (prefix: string, newline = ''): string =>
  [
    'export async function createIdentityUserIn(tx, input) {',
    `  const [row] = await tx.$queryRaw\`${prefix}${newline}SELECT public.identity_create_user(\${input.email}::text, \${input.name ?? null}::text) AS id\`;`,
    '  return row;',
    '}',
    '',
  ].join('\n');

const keyOfFinding = (src: string, purposeOrCheck: string): string | undefined =>
  subjectsOf(src).find((s) => s.includes(purposeOrCheck));

describe('NG-609: a named callback body is part of the CHECK D key', () => {
  test('a changed body of a named fetcher changes the key (red)', () => {
    const before = keyOfFinding(NAMED('mode: 1'), 'alerts-daily.enabledSearches');
    const after = keyOfFinding(NAMED('mode: 2'), 'alerts-daily.enabledSearches');
    expect(before).toBeDefined();
    expect(after).not.toBe(before);
  });

  test('a line shift above the named fetcher keeps the key (green)', () => {
    const src = NAMED('mode: 1');
    expect(subjectsOf(shift(src))).toEqual(subjectsOf(src));
  });

  test('a body change behind a parameter (wrapper + same-file callers) changes the key', () => {
    const before = subjectsOf(WRAPPED('a'));
    const after = subjectsOf(WRAPPED('b'));
    expect(before).toHaveLength(1);
    expect(after).not.toEqual(before);
  });

  test('a line shift around the wrapper and its callers keeps the key', () => {
    const src = WRAPPED('a');
    expect(subjectsOf(shift(src))).toEqual(subjectsOf(src));
  });

  test('an injectable (`options.g ?? (cb) => …`) resolves its caller bodies too', () => {
    const before = subjectsOf(INJECTABLE('pending'));
    const after = subjectsOf(INJECTABLE('sent'));
    expect(before).toHaveLength(1);
    expect(after).not.toEqual(before);
  });

  test('withSystemScopeOn: the fourth argument is the callback, its body is digested', () => {
    const before = keyOfFinding(ON_FORM('x: 1'), 'stuck-leads.list');
    const after = keyOfFinding(ON_FORM('x: 2'), 'stuck-leads.list');
    expect(before).toBeDefined();
    expect(after).not.toBe(before);
  });

  test('an imported callback is UNRESOLVED: reported, not silently digested', () => {
    const findings = findingsOf(IMPORTED);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.unresolved).toEqual(['lastCount']);
  });

  test('an inline callback is resolved by nothing: no unresolved note, key unchanged', () => {
    const src = [
      "export async function j() { return withSystemScope('cross-tenant-job', 'a.b', async (tx) => tx.x.findMany()); }",
      '',
    ].join('\n');
    const [f] = findingsOf(src);
    expect(f?.unresolved).toBeUndefined();
  });
});

describe('NG-609: the identity SQL key covers the whole statement, not only the call parens', () => {
  test('a change to the SQL text outside identity_create_user(…) changes the key (red)', () => {
    const before = subjectsOf(SQL('')).find((s) => s.startsWith('identity-create:sql@'));
    const after = subjectsOf(SQL('WITH _p AS (SELECT 1) ')).find((s) => s.startsWith('identity-create:sql@'));
    expect(before).toBeDefined();
    expect(after).not.toBe(before);
  });

  test('a reflow of the statement (newline, spacing) keeps the key (green)', () => {
    const flat = subjectsOf(SQL('WITH _p AS (SELECT 1) ')).find((s) => s.startsWith('identity-create:sql@'));
    const reflowed = subjectsOf(SQL('WITH _p AS (SELECT 1)  ', '\n    ')).find((s) =>
      s.startsWith('identity-create:sql@')
    );
    expect(reflowed).toBe(flat);
  });

  test('a line shift above the statement keeps the key (green)', () => {
    const src = SQL('');
    expect(subjectsOf(shift(src))).toEqual(subjectsOf(src));
  });
});

describe('NG-609: --prune deletes at zero and says so', () => {
  const entry = (subject: string, count: number): BaselineKey & { count: number } => ({
    check: 'D',
    file: 'src/lib/x.ts',
    subject,
    count,
  });

  test('a lowered count stays, an entry at zero is removed and returned', () => {
    const a = entry('system-scope:a/withSystemScope@f#c~0000000000000000', 2);
    const b = entry('system-scope:b/withSystemScope@g#d~1111111111111111', 1);
    const out = pruneBaselineEntries(
      [a, b],
      [
        { entry: a, found: 1 },
        { entry: b, found: 0 },
      ]
    );
    expect(out.entries).toEqual([{ ...a, count: 1 }]);
    expect(out.removed).toEqual([b]);
  });

  test('deleting an entry prints the reason line (yeni anahtar için gerekçe yazılmalı)', () => {
    const b = entry('system-scope:b/withSystemScope@g#d~1111111111111111', 1);
    const note = pruneRemovalNote([b]).join('\n');
    expect(note).toContain('yeni anahtar için gerekçe yazılmalı');
    expect(note).toContain('Removed 1 entry at count 0');
  });

  test('pruning without a deletion prints no reason line', () => {
    const a = entry('system-scope:a/withSystemScope@f#c~0000000000000000', 2);
    const out = pruneBaselineEntries([a], [{ entry: a, found: 1 }]);
    expect(out.removed).toEqual([]);
    expect(pruneRemovalNote(out.removed)).toEqual([]);
  });

  test('pruning never creates an entry', () => {
    const a = entry('system-scope:a/withSystemScope@f#c~0000000000000000', 1);
    const out = pruneBaselineEntries([a], [{ entry: a, found: 0 }]);
    expect(out.entries).toEqual([]);
  });
});
