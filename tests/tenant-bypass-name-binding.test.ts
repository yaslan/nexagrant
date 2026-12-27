import { describe, expect, test } from 'vitest';
import { blankNonCode, sanctionedEscapeFindings } from '../scripts/tenant-bypass-scan';

/**
 * NG-616. A callback name is bound to its declaration by SCOPE, not by "the first
 * declaration in the file with that name". Before, a second declaration of the same name
 * (or one that merely shares a parameter's name) was digested instead of the real body,
 * so a change to the real body kept the key and the gate stayed green without a warning.
 * Each case changes only the REAL body and expects the key to change.
 */

const FILE = 'src/lib/fixture-name-binding.ts';

const findingsOf = (lines: readonly string[]) => {
  const source = lines.join('\n');
  return sanctionedEscapeFindings(FILE, source, blankNonCode(source).split('\n'));
};
const only = (lines: readonly string[]) => {
  const found = findingsOf(lines);
  expect(found).toHaveLength(1);
  return found[0]!;
};

const CALL = "  return withSystemScope('cross-tenant-job', 'a.b', load);";

/** blog.ts (C6): a top-level `callback` shares its name with the wrapper's parameter. */
const PARAMETER_SHADOWS = (title: string, decoy = '1') => [
  `function callback() { return ${decoy}; }`,
  'function adminWrite(context, callback) {',
  "  return withSystemScope('platform-admin', `admin-blog.${context}`, callback);",
  '}',
  'export async function create() {',
  `  return adminWrite('create', async (tx) => tx.blogPost.create({ data: { title: '${title}' } }));`,
  '}',
];

/** alerts-daily.ts (C5): an earlier function holds its own nested `load`. */
const NESTED_DECOY = (where: string, decoy = '1') => [
  'function other() {',
  `  function load() { return ${decoy}; }`,
  '  return load();',
  '}',
  `async function load(tx) { return tx.savedSearch.findMany({ where: { ${where} } }); }`,
  'export async function job() {',
  CALL,
  '}',
];

describe('NG-616: a callback name is bound by scope', () => {
  test('a parameter wins over a top-level function of the same name', () => {
    expect(only(PARAMETER_SHADOWS('b')).subject).not.toBe(only(PARAMETER_SHADOWS('a')).subject);
  });

  test('a nested function of the same name in another scope is not the callback', () => {
    expect(only(NESTED_DECOY('mode: 2')).subject).not.toBe(only(NESTED_DECOY('mode: 1')).subject);
  });

  test('changing only the unrelated declaration keeps the key', () => {
    expect(only(PARAMETER_SHADOWS('a', '2')).subject).toBe(only(PARAMETER_SHADOWS('a')).subject);
    expect(only(NESTED_DECOY('mode: 1', '2')).subject).toBe(only(NESTED_DECOY('mode: 1')).subject);
  });

  test('an inner declaration wins over a top-level one', () => {
    const src = (body: string) => [
      'function load() { return 1; }',
      'export async function job() {',
      `  const load = async (tx) => tx.lead.findMany({ where: { ${body} } });`,
      CALL,
      '}',
    ];
    expect(only(src('x: 2')).subject).not.toBe(only(src('x: 1')).subject);
  });

  test('a helper named inside the callback body is bound by scope too', () => {
    const src = (body: string) => [
      'function other() { const query = () => 0; return query(); }',
      `function query(tx) { return tx.lead.findMany({ where: { ${body} } }); }`,
      'async function load(tx) { return query(tx); }',
      'export async function job() {',
      CALL,
      '}',
    ];
    expect(only(src('x: 2')).subject).not.toBe(only(src('x: 1')).subject);
  });

  test('every declaration of an overloaded function counts, not only the first signature', () => {
    const src = (body: string) => [
      'function load(tx: string): unknown;',
      'function load(tx: number): unknown;',
      `function load(tx: unknown): unknown { return ${body}; }`,
      'export async function job() {',
      CALL,
      '}',
    ];
    expect(only(src('2')).subject).not.toBe(only(src('1')).subject);
  });

  test('callers of a wrapper are matched by scope: a same-named inner function is not one', () => {
    const src = (decoy: string) => [
      'function run(cb) {',
      "  return withSystemScope('cross-tenant-job', 'a.b', cb);",
      '}',
      'export const real = () => run(async (tx) => tx.lead.count());',
      `export function other() { const run = (cb) => cb; return run(() => ${decoy}); }`,
    ];
    expect(only(src('2')).subject).toBe(only(src('1')).subject);
  });
});

describe('NG-616: what cannot be bound is reported', () => {
  test('a local value that shadows a function is unresolved, not that function', () => {
    const f = only([
      'function load() { return 1; }',
      'export async function job(options) {',
      '  const load = options.load;',
      CALL,
      '}',
    ]);
    expect(f.unresolved).toEqual(['load']);
  });

  test('a redeclared name with one non-function value is digested and reported', () => {
    const src = (body: string) => [
      `var load = (tx) => ${body};`,
      'var load = other.load;',
      'export async function job() {',
      CALL,
      '}',
    ];
    expect(only(src('1')).unresolved).toEqual(['load']);
    expect(only(src('2')).subject).not.toBe(only(src('1')).subject);
  });

  test('a parameter of an exported arrow has callers this file cannot see', () => {
    const wrapper = (head: string, tail: string[] = []) => [
      `${head} = (cb) => withSystemScope('cross-tenant-job', 'a.b', cb);`,
      'export const real = () => run(async (tx) => tx.lead.count());',
      ...tail,
    ];
    expect(only(wrapper('const run')).unresolved).toBeUndefined();
    expect(only(wrapper('export const run')).unresolved).toEqual(['cb']);
    expect(only(wrapper('const run', ['export { run as scoped };'])).unresolved).toEqual(['cb']);
  });

  test.each(['helpers.load', 'flag ? load : load', 'load.bind(null)', 'wrap(load)'])(
    'the callback form `%s` is unresolved, given directly or by a wrapper caller',
    (form) => {
      const direct = only([
        'async function load(tx) { return tx.lead.count(); }',
        `export const job = () => withSystemScope('cross-tenant-job', 'a.b', ${form});`,
      ]);
      expect(direct.unresolved).toEqual([form]);
      const viaWrapper = only([
        'async function load(tx) { return tx.lead.count(); }',
        "function run(cb) { return withSystemScope('cross-tenant-job', 'a.b', cb); }",
        `export const job = () => run(${form});`,
      ]);
      expect(viaWrapper.unresolved).toEqual([form]);
    }
  );
});

describe('NG-616: whitespace inside a SQL literal is meaning, outside it is layout', () => {
  const sql = (statement: string) =>
    only([
      'export async function createRow(tx, input) {',
      `  return tx.$queryRaw\`${statement}\`;`,
      '}',
    ]).subject;
  const CALL_SQL = 'SELECT public.identity_create_user(${input.email}::text)';

  test('a space added inside a string literal or a quoted name changes the key', () => {
    expect(sql(`${CALL_SQL}, 'a  b'`)).not.toBe(sql(`${CALL_SQL}, 'a b'`));
    expect(sql(`${CALL_SQL} AS "a  b"`)).not.toBe(sql(`${CALL_SQL} AS "a b"`));
  });

  test('an apostrophe in a SQL comment does not hide the literal after it', () => {
    const head = `-- don't\n${CALL_SQL}`;
    expect(sql(`${head}, 'a  b'`)).not.toBe(sql(`${head}, 'a b'`));
  });

  test('a reflow outside the literals keeps the key', () => {
    expect(sql(`${CALL_SQL},\n     'a b'`)).toBe(sql(`${CALL_SQL}, 'a b'`));
  });
});
