import { describe, expect, test } from 'vitest';
import {
  blankNonCode,
  compareToBaseline,
  sanctionedEscapeFindings,
  subjectBase,
  type BaselineKey,
} from '../scripts/tenant-bypass-scan';

/**
 * NG-608. The identity path (`createIdentityUserIn` and the SQL `identity_create_user`
 * call) carries the same argument-list digest as CHECK D's system-scope key (NG-592
 * round 2 / round 4). Before, `identity-create:helper@<fn>` held no literal: a changed
 * `email` in `scripts/create-superadmin.ts:28` kept the gate green (I1). Each rule is
 * pinned from both sides: an argument change must change the key (red), a line shift,
 * a comment or a reflow must not (green). Reference, alias and sql-dynamic subjects name
 * no function and carry no digest, so they are unchanged.
 */

const HEX16 = /~[0-9a-f]{16}$/;

const subjectsOf = (file: string, source: string): string[] =>
  sanctionedEscapeFindings(file, source, blankNonCode(source).split('\n')).map((f) => f.subject);

const FILE = 'scripts/fixture-create-superadmin.ts';

/** Shaped like scripts/create-superadmin.ts: one helper call inside `main`. */
const HELPER = (email: string): string =>
  [
    'async function main(tx) {',
    `  const newUser = await createIdentityUserIn(tx, { email: '${email}', name: 'Admin', locale: 'tr' });`,
    '  return newUser;',
    '}',
    '',
  ].join('\n');

/** Shaped like src/lib/system-scope.ts: the SQL call, with the arguments inside the template. */
const SQL = (email: string): string =>
  [
    'export async function createIdentityUserIn(tx, input) {',
    '  const [row] = await tx.$queryRaw`',
    "    SELECT public.identity_create_user('" + email + "'::text, NULL::text, NULL::text, NULL::timestamptz, NULL::text) AS id`;",
    '  return row;',
    '}',
    '',
  ].join('\n');

describe('NG-608 — the identity helper key carries a 16-hex argument digest', () => {
  test('a helper call is keyed identity-create:helper@<fn>~<digest>', () => {
    const keys = subjectsOf(FILE, HELPER('admin@example.com'));
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^identity-create:helper@main~[0-9a-f]{16}$/);
  });

  test('I1 mutation: the email argument changed to attacker@evil.example is a new key', () => {
    const before = subjectsOf(FILE, HELPER('admin@example.com'));
    const after = subjectsOf(FILE, HELPER('attacker@evil.example'));
    expect(after).not.toEqual(before);
    // The base (helper, function) is unchanged; only the digest moved.
    expect(after.map(subjectBase)).toEqual(before.map(subjectBase));
    expect(after[0]).toMatch(HEX16);
  });

  test('a changed locale literal in the same call is a new key', () => {
    const base = HELPER('admin@example.com');
    const tr = subjectsOf(FILE, base);
    const en = subjectsOf(FILE, base.replace("locale: 'tr'", "locale: 'en'"));
    expect(en).not.toEqual(tr);
  });

  test('a comment above the call and a reflowed argument list keep the key (green)', () => {
    const base = HELPER('admin@example.com');
    const shifted = `// header one\n// header two\n\n${base}`;
    const reflowed = base.replace(
      "{ email: 'admin@example.com', name: 'Admin', locale: 'tr' }",
      "{\n      email: 'admin@example.com',\n      name: 'Admin',\n      locale: 'tr',\n    }"
    );
    expect(subjectsOf(FILE, shifted)).toEqual(subjectsOf(FILE, base));
    expect(subjectsOf(FILE, reflowed)).toEqual(subjectsOf(FILE, base));
  });

  test('whitespace between the helper name and its paren is trivia: the key stays green', () => {
    const base = HELPER('admin@example.com');
    const spaced = base.replace('createIdentityUserIn(', 'createIdentityUserIn (');
    expect(subjectsOf(FILE, spaced)).toEqual(subjectsOf(FILE, base));
  });
});

describe('NG-608 — the identity SQL key carries a 16-hex argument digest', () => {
  test('the SQL call is keyed identity-create:sql@<fn>~<digest>', () => {
    const keys = subjectsOf('src/lib/system-scope.ts', SQL('a@b.c'));
    expect(keys).toEqual([expect.stringMatching(/^identity-create:sql@createIdentityUserIn~[0-9a-f]{16}$/)]);
  });

  test('a changed address inside the SQL call arguments is a new key', () => {
    const before = subjectsOf('src/lib/system-scope.ts', SQL('a@b.c'));
    const after = subjectsOf('src/lib/system-scope.ts', SQL('attacker@evil.example'));
    expect(after).not.toEqual(before);
    expect(after.map(subjectBase)).toEqual(before.map(subjectBase));
  });

  test('a line shift above the SQL call keeps the key', () => {
    const base = SQL('a@b.c');
    expect(subjectsOf('src/lib/system-scope.ts', `// one\n${base}`)).toEqual(
      subjectsOf('src/lib/system-scope.ts', base)
    );
  });

  test('the non-call subjects name no function and carry no digest', () => {
    const src = [
      'export async function f(tx, m) {',
      "  const x = m['createIdentityUserIn'];",
      "  const y = 'identity_create_' + 'user';",
      '  return x;',
      '}',
      '',
    ].join('\n');
    const subjects = subjectsOf('scripts/fixture-ref.ts', src);
    expect(subjects.length).toBeGreaterThan(0);
    for (const s of subjects) expect(s).not.toMatch(/~/);
  });
});

describe('NG-608 — a body change makes the baselined identity entry stale (red)', () => {
  const entry = (subject: string): BaselineKey & { reason: string } => ({
    check: 'D',
    file: FILE,
    subject,
    count: 1,
    reason: 'fixture',
  });

  test('a baselined helper key with the digest stays green while the argument is unchanged', () => {
    const current = subjectsOf(FILE, HELPER('admin@example.com'))[0] ?? '';
    const cmp = compareToBaseline(
      [{ check: 'D', file: FILE, subject: current, line: 2, text: '' }],
      [entry(current)]
    );
    expect(cmp.introduced).toEqual([]);
    expect(cmp.stale).toEqual([]);
  });

  test('changing the email argument: the old entry is stale and the new key is introduced (gate red)', () => {
    const old = subjectsOf(FILE, HELPER('admin@example.com'))[0] ?? '';
    const mutated = subjectsOf(FILE, HELPER('attacker@evil.example'));
    const cmp = compareToBaseline(
      mutated.map((subject) => ({ check: 'D' as const, file: FILE, subject, line: 2, text: '' })),
      [entry(old)]
    );
    expect(cmp.introduced.map((f) => f.subject)).toEqual(mutated);
    expect(cmp.stale.map((s) => s.entry.subject)).toEqual([old]);
  });

  test('a pre-NG-608 bare key (identity-create:helper@main, no digest) no longer matches: red', () => {
    const current = subjectsOf(FILE, HELPER('admin@example.com'))[0] ?? '';
    const cmp = compareToBaseline(
      [{ check: 'D', file: FILE, subject: current, line: 2, text: '' }],
      [entry('identity-create:helper@main')]
    );
    expect(cmp.introduced).toHaveLength(1);
    expect(cmp.stale.map((s) => s.entry.subject)).toEqual(['identity-create:helper@main']);
  });
});
