import { describe, expect, test } from 'vitest';
import {
  blankNonCode,
  compareToBaseline,
  sanctionedEscapeFindings,
  subjectBase,
  type Finding,
} from '../scripts/tenant-bypass-scan';

/**
 * NG-592 round 2 (PR #660 review, Bulgu 1–3). The CHECK D key carries a digest of the
 * call's whole argument list, callback body included. Each rule is pinned from both
 * sides: a body change under an unchanged purpose/helper/function/context literal must
 * change the key (red), and a line shift, a comment or a reflowed argument list must not
 * (green). A key that changed also makes the old entry STALE, and the gate names it.
 */

const keysOf = (file: string, source: string): string[] =>
  sanctionedEscapeFindings(file, source, blankNonCode(source).split('\n')).map((f) => f.subject);

/** The seeder shape from prisma/seed-m6-evaluations.ts: one literal context, one address in the body. */
const SEED = (email: string): string =>
  [
    'export async function seedReviewers(tx) {',
    "  await withSystemScope('platform-admin', 'seed-m6-evaluations.reviewer3', (t) =>",
    `    t.user.upsert({ where: { email: '${email}' }, update: {}, create: { email: '${email}' } })`,
    '  );',
    '}',
    '',
  ].join('\n');

const FILE = 'prisma/fixture-seed.ts';

describe('NG-592 round 2 Bulgu 1 — the same literal with a changed body is a new key (red)', () => {
  test('mutation A: reviewer3@demo.local -> attacker@evil.example under the same context literal', () => {
    const before = keysOf(FILE, SEED('reviewer3@demo.local'));
    const after = keysOf(FILE, SEED('attacker@evil.example'));
    expect(after).not.toEqual(before);
    // The base (purpose, helper, function, context) is unchanged; only the digest moved.
    expect(after.map(subjectBase)).toEqual(before.map(subjectBase));
    expect(after[0]).toContain('#seed-m6-evaluations.reviewer3~');
  });

  test('a changed query field in the body (where by id instead of email) is a new key', () => {
    const base = SEED('reviewer3@demo.local');
    const byId = base.replace("where: { email: 'reviewer3@demo.local' }", "where: { id: 'reviewer3' }");
    expect(keysOf(FILE, byId)).not.toEqual(keysOf(FILE, base));
  });

  test('a changed callee in the body (delete for upsert) is a new key', () => {
    const base = SEED('reviewer3@demo.local');
    const del = base.replace('t.user.upsert({ where: { email', 't.user.deleteMany({ where: { email');
    expect(keysOf(FILE, del)).not.toEqual(keysOf(FILE, base));
  });
});

describe('NG-592 round 2 Bulgu 1 — line shifts, comments and reflowed whitespace stay green', () => {
  test('M3: comment lines above the call keep the key (the old line-shift guarantee)', () => {
    const base = SEED('reviewer3@demo.local');
    const shifted = `// header line one\n// header line two\n\n${base}`;
    expect(keysOf(FILE, shifted)).toEqual(keysOf(FILE, base));
  });

  test('a comment inside the argument list, and a reflowed argument list, keep the key', () => {
    const base = SEED('reviewer3@demo.local');
    const annotated = base
      .replace('(t) =>', '(t) => /* reviewer three, demo only */')
      .replace('update: {},', 'update:\n      /* no changes on re-run */ {},');
    const reflowed = base.replace("    t.user.upsert({ where: { email: 'reviewer3@demo.local' }, update: {}, create: { email: 'reviewer3@demo.local' } })", "    t.user.upsert({\n      where: { email: 'reviewer3@demo.local' },\n      update: {},\n      create: { email: 'reviewer3@demo.local' },\n    })");
    expect(keysOf(FILE, annotated)).toEqual(keysOf(FILE, base));
    expect(keysOf(FILE, reflowed)).toEqual(keysOf(FILE, base));
  });

  test('a string literal change is NOT whitespace: a different address with a space in it is a new key', () => {
    const base = SEED('reviewer3@demo.local');
    const spaced = SEED('reviewer3 @demo.local');
    expect(keysOf(FILE, spaced)).not.toEqual(keysOf(FILE, base));
  });

  test('the inner whitespace of a string literal counts: two spaces are not one', () => {
    const base = SEED('reviewer3  @demo.local');
    const single = SEED('reviewer3 @demo.local');
    expect(keysOf(FILE, base)).not.toEqual(keysOf(FILE, single));
  });

  test('a trailing comma before a closer is formatting, not a body change', () => {
    const base = SEED('reviewer3@demo.local');
    const comma = base.replace("create: { email: 'reviewer3@demo.local' } })", "create: { email: 'reviewer3@demo.local' }, })");
    expect(keysOf(FILE, comma)).toEqual(keysOf(FILE, base));
  });
});

describe('NG-592 round 2 Bulgu 2 — <dynamic> context: a body swap in the same function is a new key (red)', () => {
  const DYN = (body: string) =>
    `export async function seedDyn(tx, ctx) {\n  return withSystemScope('platform-admin', ctx, (t) => ${body});\n}\n`;

  test('one dynamic call replaced by another dynamic call with a different body', () => {
    const before = keysOf(FILE, DYN("t.user.findUnique({ where: { id: 'a' } })"));
    const after = keysOf(FILE, DYN("t.user.findUnique({ where: { id: 'b' } })"));
    expect(before[0]).toContain('#<dynamic>~');
    expect(after).not.toEqual(before);
    expect(after.map(subjectBase)).toEqual(before.map(subjectBase));
  });

  test('two dynamic calls in one function: replacing the second with a different call changes the key set', () => {
    const two = (second: string) =>
      [
        'export async function seedTwo(tx, a, b) {',
        "  await withSystemScope('platform-admin', a, (t) => t.user.findMany());",
        `  await withSystemScope('platform-admin', b, (t) => ${second});`,
        '}',
        '',
      ].join('\n');
    const before = keysOf(FILE, two('t.user.findMany()'));
    const after = keysOf(FILE, two('t.user.deleteMany()'));
    expect(before).toHaveLength(2);
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).not.toEqual(before[1]);
  });

  test('a dynamic context keeps the <dynamic> marker; only the digest carries the body', () => {
    const keys = keysOf(FILE, DYN('t.user.findMany()'));
    expect(keys).toHaveLength(1);
    expect(subjectBase(keys[0] ?? '')).toBe('system-scope:platform-admin/withSystemScope@seedDyn#<dynamic>');
    expect(keys[0]).toMatch(/~[0-9a-f]{12}$/);
  });
});

describe('NG-592 round 2 Bulgu 3 — a changed body makes the old entry stale; nothing is carried over', () => {
  const findingsOf = (source: string): Finding[] =>
    sanctionedEscapeFindings(FILE, source, blankNonCode(source).split('\n'));

  test('the old entry is stale, its reason stays on it, and the new key is introduced', () => {
    const oldKey = keysOf(FILE, SEED('reviewer3@demo.local'))[0] ?? '';
    const entries = [{ check: 'D' as const, file: FILE, subject: oldKey, count: 1, kind: 'system-scope', reason: 'written for the old body' }];
    const cmp = compareToBaseline(findingsOf(SEED('attacker@evil.example')), entries);
    expect(cmp.stale).toHaveLength(1);
    expect(cmp.stale[0]?.entry.subject).toBe(oldKey);
    expect(cmp.stale[0]?.entry.reason).toBe('written for the old body');
    expect(cmp.stale[0]?.replacedBy.map((f) => f.subject)).toEqual([keysOf(FILE, SEED('attacker@evil.example'))[0]]);
    expect(cmp.introduced).toHaveLength(1);
    // No entry is created for the new key: the reason has to be written again by hand.
    expect(cmp.introduced[0]?.subject).not.toBe(oldKey);
  });

  test('an unchanged call is not stale because a sibling in the same function changed', () => {
    const src = (bodyB: string) =>
      [
        'export async function seedBoth(tx) {',
        "  await withSystemScope('platform-admin', 'a', (t) => t.user.findMany());",
        `  await withSystemScope('platform-admin', 'b', (t) => ${bodyB});`,
        '}',
        '',
      ].join('\n');
    const entries = keysOf(FILE, src('t.user.findMany()')).map((subject) => ({
      check: 'D' as const,
      file: FILE,
      subject,
      count: 1,
      kind: 'system-scope',
      reason: 'r',
    }));
    const cmp = compareToBaseline(findingsOf(src('t.user.deleteMany()')), entries);
    expect(cmp.stale.map((s) => subjectBase(s.entry.subject))).toEqual([
      'system-scope:platform-admin/withSystemScope@seedBoth#b',
    ]);
    expect(cmp.introduced).toHaveLength(1);
  });

  test('a call moved to another function is a new key but NOT a stale entry (a different base)', () => {
    const inSeed = SEED('reviewer3@demo.local');
    const inOther = inSeed.replace('export async function seedReviewers', 'export async function otherFn');
    const entries = [{ check: 'D' as const, file: FILE, subject: keysOf(FILE, inSeed)[0] ?? '', count: 1, kind: 'system-scope', reason: 'r' }];
    const cmp = compareToBaseline(findingsOf(inOther), entries);
    expect(cmp.stale).toEqual([]);
    expect(cmp.introduced).toHaveLength(1);
  });
});
