import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { presentIds, requireId } from './helpers/teardown-guard';

/**
 * NG-529 (ADR-0013 option C) — public.identity_create_user, the one identity write the app role may request.
 *
 * Measured as fabrika_app (NOBYPASSRLS, not the owner), the role the app runs as on live:
 *   1. A valid registration creates exactly one "User" row: locale tr, isPlatformAdmin false.
 *   2. Every invalid input is refused before a row is written (the checks in prisma/rls.sql).
 *   3. The seal does not outlive the call: an identity write in the SAME transaction after the call is refused.
 *   4. The function is owned by fabrika_system, SECURITY DEFINER with a pinned search_path, and EXECUTE is
 *      granted to fabrika_app only (no PUBLIC entry in its ACL).
 *   5. Its signature has no privilege parameter (an isPlatformAdmin flag cannot be passed in).
 *   6. fabrika_app cannot call the seal function or read the key table it is computed from.
 *
 * Mutation check (recorded in docs/agent-results/NG-529-sec-gnd-faz2b.md): with one input check removed from the
 * function, the matching row of case 2 turns red; with the check restored it is green again.
 *
 * Suite-level skip (collection time): no DATABASE_URL_RLS_TEST means no app role to test as. Once the URL is
 * there, an unreachable database fails in beforeAll: a silent skip would hide a broken guard.
 */

const env = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const read = (key: string): string | undefined => {
    let text = '';
    try {
      text = readFileSync('.env', 'utf8');
    } catch {
      return undefined;
    }
    for (const line of text.split('\n')) {
      const t = line.trim();
      const i = t.indexOf('=');
      if (i > 0 && t.slice(0, i) === key) {
        const v = t.slice(i + 1).replace(/^["']|["']$/g, '');
        return v || undefined;
      }
    }
    return undefined;
  };
  const ownerUrl = process.env.DATABASE_URL ?? read('DATABASE_URL');
  const rlsUrl = process.env.DATABASE_URL_RLS_TEST ?? read('DATABASE_URL_RLS_TEST');
  if (rlsUrl) process.env.DATABASE_URL = rlsUrl;
  const systemUrl = process.env.DATABASE_URL_SYSTEM ?? read('DATABASE_URL_SYSTEM');
  if (systemUrl) process.env.DATABASE_URL_SYSTEM = systemUrl;
  return { ownerUrl, rlsUrl };
});

const SUITE = 'identity_create_user live test';
const RUN = `ng529-${Date.now().toString(36)}-${process.pid}`;
const mail = (label: string) => `${label}-${RUN}@example.test`;
const GUARD_REFUSAL = /identity tables are written only inside a sealed system scope/;

const runSuite = env.rlsUrl ? describe : describe.skip;

let admin: PrismaClient | undefined;
let app: PrismaClient | undefined;
let lib: typeof import('@/lib/system-scope') | undefined;

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'accepted';
  } catch (e) {
    return String((e as { message?: string }).message ?? e);
  }
}

beforeAll(async () => {
  const role = await import('./helpers/live-db-role');
  const db = await import('@/lib/db');
  admin = db.createDbClient(env.ownerUrl ?? '');
  app = db.prisma;
  const reachable = await app.$queryRaw`SELECT 1`.then(() => true).catch(() => false);
  if (!reachable) throw new Error(`${SUITE}: database unreachable (DATABASE_URL_RLS_TEST)`);
  // The app singleton must be the RLS subject, not the owner, or every refusal below is vacuous.
  await role.assertRlsSubjectRole(app, SUITE);
  lib = await import('@/lib/system-scope');
}, 60_000);

afterAll(async () => {
  if (admin) {
    const users = await admin.user.findMany({ where: { email: { endsWith: `-${RUN}@example.test` } }, select: { id: true } });
    if (users.length > 0) await admin.user.deleteMany({ where: { id: { in: presentIds(users.map((u) => u.id)) } } });
    await admin.$disconnect();
  }
  await app?.$disconnect();
}, 60_000);

/** Invalid registrations: [label, email, name, image, locale]. Each must be refused with no row written. */
const BAD_INPUTS: Array<[string, string | null, string | null, string | null, string | null]> = [
  ['e-mail NULL', null, null, null, null],
  ['e-mail empty', '', null, null, null],
  ['e-mail without @', 'no-at-sign', null, null, null],
  ['e-mail with a space', 'a b@example.test', null, null, null],
  ['e-mail longer than 254', `${'a'.repeat(250)}@x.test`, null, null, null],
  ['name with a newline', mail('ctl-name'), 'ok\nevil', null, null],
  ['name longer than 200', mail('long-name'), 'x'.repeat(201), null, null],
  ['image over plain http', mail('http-img'), null, 'http://example.test/a.png', null],
  ['image with a space', mail('space-img'), null, 'https://x y', null],
  ['locale outside tr/en', mail('bad-locale'), null, null, 'de'],
];

runSuite('NG-529 identity_create_user (ADR-0013 C, as fabrika_app)', () => {
  test('a valid registration creates exactly one user: locale tr, not a platform admin', async () => {
    const email = mail('valid');
    const user = await app!.$transaction((tx) => lib!.createIdentityUserIn(tx, { email, evidence: 'operator' }));
    try {
      expect(user.email).toBe(email);
      expect(user.locale).toBe('tr');
      expect(user.isPlatformAdmin).toBe(false);
      expect(await admin!.user.count({ where: { email } })).toBe(1);
    } finally {
      await admin!.user.deleteMany({ where: { id: requireId(user.id, 'user.id') } });
    }
  });

  test.each(BAD_INPUTS)('refused, no row written: %s', async (label, email, name, image, locale) => {
    const msg = await refusal(
      app!.$queryRaw`SELECT identity_create_user(${email}::text, ${name}::text, ${image}::text, NULL::timestamptz, ${locale}::text)`
    );
    expect(msg, label).toContain('identity_create_user:');
    if (email) expect(await admin!.user.count({ where: { email } }), label).toBe(0);
  });

  // NG-529 Ö-1 (REVIEW-NG529-crw5): emailVerified is caller-supplied, so an injected app session could otherwise
  // stamp any date (1970, 2100) on a new row. Only NULL or a sign-in-time value (now, up to 10 minutes old,
  // at most 1 minute ahead of the DB clock) is accepted. Residual, accepted: an injected session can still stamp
  // now(); closing that needs the verified flag to come from a trusted provider step (ADR-0013 §7, product card).
  test.each([
    ['backdated to 1970', new Date('1970-01-01T00:00:00Z')],
    ['backdated by one day', new Date(Date.now() - 24 * 3600_000)],
    ['dated in 2100', new Date('2100-01-01T00:00:00Z')],
  ])('emailVerified %s is refused, no row written', async (label, when) => {
    const email = mail(`ev-${label.replace(/\W+/g, '-')}`);
    const msg = await refusal(
      app!.$queryRaw`SELECT identity_create_user(${email}::text, NULL::text, NULL::text, ${when}::timestamptz, NULL::text)`
    );
    expect(msg, label).toContain('identity_create_user:');
    expect(await admin!.user.count({ where: { email } }), label).toBe(0);
  });

  // NG-587: the helper's caller names its proof; only Google's stamps the row, with the database clock.
  test('evidence google-verified stamps emailVerified; operator and demo leave it NULL', async () => {
    const verified = mail('ev-now');
    const plain = mail('ev-null');
    const userA = await app!.$transaction((tx) => lib!.createIdentityUserIn(tx, { email: verified, evidence: 'google-verified' }));
    const userB = await app!.$transaction((tx) => lib!.createIdentityUserIn(tx, { email: plain, evidence: 'operator' }));
    const userC = await app!.$transaction((tx) => lib!.createIdentityUserIn(tx, { email: mail('ev-demo'), evidence: 'demo' }));
    try {
      expect(Math.abs(userA.emailVerified!.getTime() - userA.createdAt.getTime())).toBeLessThan(60_000);
      expect(userB.emailVerified).toBeNull();
      expect(userC.emailVerified).toBeNull();
    } finally {
      await admin!.user.deleteMany({ where: { id: { in: [userA.id, userB.id, userC.id] } } });
    }
  });

  test('the seal does not outlive the call: an identity write later in the same transaction is refused', async () => {
    const email = mail('sealed-after');
    const msg = await refusal(
      app!.$transaction(async (tx) => {
        await lib!.createIdentityUserIn(tx, { email, evidence: 'operator' });
        await tx.$executeRaw`UPDATE "User" SET name = name WHERE false`;
      })
    );
    expect(msg).toMatch(GUARD_REFUSAL);
    expect(await admin!.user.count({ where: { email } })).toBe(0);
  });

  test('owned by fabrika_system, SECURITY DEFINER, pinned search_path, EXECUTE for fabrika_app only (no PUBLIC)', async () => {
    const [row] = await admin!.$queryRaw<
      Array<{ owner: string; secdef: boolean; config: string[] | null; public_grants: bigint; app_exec: boolean }>
    >`
      SELECT pg_get_userbyid(p.proowner) AS owner,
             p.prosecdef AS secdef,
             p.proconfig AS config,
             (SELECT count(*) FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_grants,
             has_function_privilege('fabrika_app', p.oid, 'EXECUTE') AS app_exec
        FROM pg_proc p
       WHERE p.oid = 'public.identity_create_user(text, text, text, timestamptz, text)'::regprocedure`;
    expect(row).toBeDefined();
    expect(row!.owner).toBe('fabrika_system');
    expect(row!.secdef).toBe(true);
    // NG-529 Ö-4: pinned to pg_catalog only; "public" is not on the path (the body qualifies public."User").
    expect(row!.config).toEqual(['search_path=pg_catalog']);
    expect(Number(row!.public_grants)).toBe(0);
    expect(row!.app_exec).toBe(true);
  });

  test('the signature has no privilege parameter: an isPlatformAdmin flag cannot be passed in', async () => {
    const [row] = await admin!.$queryRaw<Array<{ args: string }>>`
      SELECT pg_get_function_identity_arguments('public.identity_create_user(text, text, text, timestamptz, text)'::regprocedure) AS args`;
    expect(row!.args).toBe('p_email text, p_name text, p_image text, p_email_verified timestamp with time zone, p_locale text');
    expect(row!.args).not.toMatch(/bool/i);
  });

  test('fabrika_app cannot call the seal function or read the key it is computed from (permission denied)', async () => {
    const seal = await refusal(app!.$queryRaw`SELECT fabrika_private.system_scope_seal('subject-scoped')`);
    expect(seal).toMatch(/permission denied/i);
    const key = await refusal(app!.$queryRaw`SELECT secret FROM fabrika_private.system_scope_key`);
    expect(key).toMatch(/permission denied/i);
  });
});
