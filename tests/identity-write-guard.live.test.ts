import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { presentIds } from './helpers/teardown-guard';
import { rolledBack } from './helpers/rolled-back-probe';
import type { PrismaClient } from '@prisma/client';
import { markProviderVerified } from '@/lib/provider-verified-email';

/**
 * NG-126 (R-d) — "User" and "Account" are written only inside a sealed system scope.
 *
 * prisma/rls.sql installs identity_write_guard: a statement trigger on both tables that
 * lets through the table owner and a sealed system scope whose purpose is subject-scoped,
 * cross-tenant-job or platform-admin, and refuses everything else. Measured here through
 * `fabrika_app` (NOBYPASSRLS, not the owner, asserted first) — the role the app runs as on
 * live. Through the local `fabrika` role (the owner) the trigger lets everything by and every
 * refusal below would pass vacuously the other way.
 *
 * The whole application is pointed at that role for this file: DATABASE_URL is swapped for
 * DATABASE_URL_RLS_TEST before anything imports @/lib/db (the trick of
 * tests/stale-relationship-reminder.live.test.ts), so the write paths run exactly as on live.
 *
 *   1. Refusals: INSERT "Account" and UPDATE "User".email with no scope; a forged
 *      `app.system_scope = 'on'` with no seal; a sealed scope of a purpose that may not write.
 *   2. Control: the same UPDATE in a sealed 'subject-scoped' scope passes.
 *   3. Every write path passes: the Auth.js adapter (createUser, linkAccount, updateUser,
 *      unlinkAccount, deleteUser), the invitation accept, the invite-code OAuth registration,
 *      the credentials registration, the deletion request and its cancellation, the erasure
 *      sweep.
 *   4. After linkAccount the three token columns of the row are NULL.
 *
 * Fixtures are written and removed over the owner handle (DATABASE_URL as it was).
 */

const env = vi.hoisted(() => {
  // Read before @/lib/env parses process.env: this file's whole point is the app role.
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
  // ADR-0013: sealed scopes (withSystemScope) run on the fabrika_system pool, not on the app role.
  const systemUrl = process.env.DATABASE_URL_SYSTEM ?? read('DATABASE_URL_SYSTEM');
  if (systemUrl) process.env.DATABASE_URL_SYSTEM = systemUrl;
  process.env.DEMO_LOGIN_ENABLED = 'true';
  return { ownerUrl, rlsUrl, sessionUserId: '' };
});

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'localhost:3000', 'x-forwarded-proto': 'http' }),
  cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));
// requestAccountDeletion / cancelAccountDeletion read the session; everything else is real.
vi.mock('@/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth')>();
  return { ...actual, auth: async () => (env.sessionUserId ? { user: { id: env.sessionUserId } } : null) };
});

const SUITE = 'identity-write-guard live test';
const RUN = `ng126-${Date.now().toString(36)}-${process.pid}`;
const mail = (label: string) => `${label}-${RUN}@example.test`;

type Lib = {
  db: typeof import('@/lib/db');
  scope: typeof import('@/lib/system-scope');
  auth: typeof import('@/lib/auth');
  accept: typeof import('@/lib/invitations/accept');
  oauthReg: typeof import('@/lib/oauth-registration');
  codes: typeof import('@/lib/agency/codes');
  token: typeof import('@/lib/secret-token');
  consent: typeof import('@/lib/legal/consent-documents');
  deletion: typeof import('@/actions/user/request-deletion');
  sweep: typeof import('@/lib/jobs/tasks/users-scheduled-deletion');
  role: typeof import('./helpers/live-db-role');
};

let lib: Lib | undefined;
let admin: PrismaClient | undefined;
let app: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const created = { tenants: new Set<string>() };

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'accepted';
  } catch (e) {
    return String((e as { message?: string }).message ?? e);
  }
}

async function plainUser(label: string): Promise<string> {
  const u = await admin!.user.create({ data: { email: mail(label), name: label } });
  return u.id;
}

beforeAll(async () => {
  const role = await import('./helpers/live-db-role');
  if (!role.requireRlsTestUrl(env.rlsUrl, SUITE)) {
    skipReason = 'DATABASE_URL_RLS_TEST is not set. Run `pnpm db:rls-role`.';
    return;
  }
  const db = await import('@/lib/db');
  admin = db.createDbClient(env.ownerUrl ?? '');
  app = db.prisma;
  const reachable = await app.$queryRaw`SELECT 1`.then(() => true).catch(() => false);
  if (!reachable) {
    skipReason = 'database unavailable';
    role.skipOrFailInCi(SUITE, skipReason);
    return;
  }
  // The app singleton must be the RLS subject, not the owner, or every refusal is vacuous.
  await role.assertRlsSubjectRole(app, SUITE);
  const trigger = await admin.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*) AS n FROM pg_trigger
     WHERE tgname = 'identity_write_guard'
       AND tgrelid IN ('public."User"'::regclass, 'public."Account"'::regclass)`;
  if (Number(trigger[0]?.n ?? 0) !== 2) throw new Error(`${SUITE}: identity_write_guard is not installed; run \`pnpm db:rls\``);
  lib = {
    db,
    scope: await import('@/lib/system-scope'),
    auth: await import('@/lib/auth'),
    accept: await import('@/lib/invitations/accept'),
    oauthReg: await import('@/lib/oauth-registration'),
    codes: await import('@/lib/agency/codes'),
    token: await import('@/lib/secret-token'),
    consent: await import('@/lib/legal/consent-documents'),
    deletion: await import('@/actions/user/request-deletion'),
    sweep: await import('@/lib/jobs/tasks/users-scheduled-deletion'),
    role,
  };
  ready = true;
}, 60_000);

afterAll(async () => {
  if (admin) {
    const users = await admin.user.findMany({ where: { email: { endsWith: `-${RUN}@example.test` } }, select: { id: true } });
    const userIds = users.map((u) => u.id);
    if (userIds.length > 0) {
      const memberships = await admin.membership.findMany({ where: { userId: { in: userIds } }, select: { tenantId: true } });
      for (const m of memberships) created.tenants.add(m.tenantId);
      await admin.user.deleteMany({ where: { id: { in: presentIds(userIds) } } });
    }
    if (created.tenants.size > 0) await admin.tenant.deleteMany({ where: { id: { in: presentIds([...created.tenants]) } } });
    await admin.$disconnect();
  }
  await app?.$disconnect();
}, 60_000);

/** A Google user as the signIn callback leaves it: address verified (NG-587). */
const verified = <T extends { email: string }>(user: T): T => {
  markProviderVerified(user);
  return user;
};

describe('NG-126 identity_write_guard (as fabrika_app)', () => {
  test('INSERT "Account" outside a system scope is refused', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const userId = await plainUser('ins');
    const msg = await refusal(
      // A complete row: with the guard gone this statement succeeds (mutation check, NG-126 report).
      app!.$executeRaw`INSERT INTO "Account" ("userId", type, provider, "providerAccountId", "updatedAt")
                       VALUES (${userId}, 'oidc', 'google', ${`sub-ins-${RUN}`}, now())`
    );
    expect(msg).toContain('identity tables are written only inside a sealed system scope');
    expect(await admin!.account.count({ where: { userId } })).toBe(0);
  });

  test('UPDATE "User" SET email outside a system scope is refused', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const userId = await plainUser('upd');
    const msg = await refusal(app!.$executeRaw`UPDATE "User" SET email = ${mail('stolen')} WHERE id = ${userId}`);
    expect(msg).toContain('identity tables are written only inside a sealed system scope');
    expect((await admin!.user.findUniqueOrThrow({ where: { id: userId } })).email).toBe(mail('upd'));
  });

  // fabrika_app holds no TRUNCATE privilege on "Account" (measured: 42501 "permission denied", before the
  // trigger is reached), so on this role the GRANT refuses first. The trigger's own TRUNCATE coverage is pinned
  // by the next test (tgtype bit 32), not by this refusal.
  test('TRUNCATE "Account" outside a system scope is refused, and the rows survive', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const userId = await plainUser('trunc');
    await admin!.account.create({ data: { userId, type: 'oidc', provider: 'google', providerAccountId: `sub-trunc-${RUN}` } });
    // Rolled back on purpose: if the guard ever let TRUNCATE through, the sentinel throw inside rolledBack would
    // undo it, so the proof cannot empty a table even when it fails. The scanners exempt this statement only here.
    const msg = await refusal(rolledBack(app!, 'TRUNCATE "Account"'));    expect(msg).toMatch(/identity tables are written only inside a sealed system scope|permission denied for table "?Account"?/);
    expect(await admin!.account.count({ where: { userId } })).toBe(1);
  });

  test('identity_write_guard is registered for TRUNCATE on both tables (tgtype bit 32)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const rows = await admin!.$queryRaw<Array<{ rel: string; tgtype: number }>>`
      SELECT tgrelid::regclass::text AS rel, tgtype::int AS tgtype FROM pg_trigger WHERE tgname = 'identity_write_guard'`;
    expect(rows.map((r) => r.rel).sort()).toEqual(['"Account"', '"User"']);
    for (const r of rows) expect(r.tgtype & 32).not.toBe(0);
  });

  test('a forged app.system_scope = on without the seal is refused', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const userId = await plainUser('forge');
    const msg = await refusal(
      app!.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.system_scope', 'on', true), set_config('app.system_scope_purpose', 'subject-scoped', true)`;
        await tx.$executeRaw`UPDATE "User" SET email = ${mail('forged')} WHERE id = ${userId}`;
      })
    );
    expect(msg).toContain('identity tables are written only inside a sealed system scope');
  });

  test('a sealed scope of a read-only purpose is refused; subject-scoped passes (control)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const userId = await plainUser('purpose');
    for (const purpose of ['tenant-discovery', 'public-intake', 'platform-aggregate'] as const) {
      const msg = await refusal(
        lib!.scope.withSystemScope(purpose, 'ng126.test', (tx) => tx.user.update({ where: { id: userId }, data: { name: 'x' } }))
      );
      expect(msg, purpose).toContain('identity tables are written only inside a sealed system scope');
    }
    await lib!.scope.withSystemScope('subject-scoped', 'ng126.test', (tx) =>
      tx.user.update({ where: { id: userId }, data: { name: 'scoped' } })
    );
    expect((await admin!.user.findUniqueOrThrow({ where: { id: userId } })).name).toBe('scoped');
  });

  test('createIdentityUserIn leaves the tenant scope and no seal behind (NG-529 C)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const tenant = await admin!.tenant.create({ data: { name: `ng126 restore ${RUN}`, slug: `restore-${RUN}`, country: 'TR' } });
    created.tenants.add(tenant.id);
    const seen = await lib!.db.withTenantOn(app!, tenant.id, async (tx) => {
      const made = await lib!.scope.createIdentityUserIn(tx, { email: mail('restore'), evidence: 'operator' });
      expect(made.email).toBe(mail('restore'));
      const [after] = await tx.$queryRaw<Array<{ flag: string; purpose: string; token: string; tenant: string }>>`
        SELECT coalesce(current_setting('app.system_scope', true), '') AS flag,
               coalesce(current_setting('app.system_scope_purpose', true), '') AS purpose,
               coalesce(current_setting('app.system_scope_token', true), '') AS token,
               coalesce(current_setting('app.tenant_id', true), '') AS tenant`;
      return after;
    });
    expect(seen).toEqual({ flag: '', purpose: '', token: '', tenant: tenant.id });
  });

  test('Auth.js adapter: createUser, linkAccount (tokens dropped), updateUser, unlinkAccount, deleteUser', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const adapter = lib!.auth.authConfig.adapter!;
    const incoming = { id: 'ignored', email: mail('adapter'), emailVerified: null, name: 'Adapter' };
    markProviderVerified(incoming); // what the signIn callback does (NG-587)
    const user = await adapter.createUser!(incoming);
    expect(user.email).toBe(mail('adapter'));
    expect(await admin!.user.count({ where: { id: user.id } })).toBe(1);

    const sub = `sub-adapter-${RUN}`;
    await adapter.linkAccount!({
      userId: user.id,
      type: 'oidc',
      provider: 'google',
      providerAccountId: sub,
      access_token: 'ya29.fake-access',
      refresh_token: '1//fake-refresh',
      id_token: 'eyJfake.id.token',
      expires_at: 1_900_000_000,
      token_type: 'bearer',
      scope: 'openid email profile',
    });
    const row = await admin!.account.findUniqueOrThrow({
      where: { provider_providerAccountId: { provider: 'google', providerAccountId: sub } },
    });
    expect({ access: row.access_token, refresh: row.refresh_token, id: row.id_token }).toEqual({
      access: null,
      refresh: null,
      id: null,
    });
    expect(row.userId).toBe(user.id);
    expect(row.scope).toBe('openid email profile');

    await adapter.updateUser!({ id: user.id, name: 'Renamed' });
    expect((await admin!.user.findUniqueOrThrow({ where: { id: user.id } })).name).toBe('Renamed');

    await adapter.unlinkAccount!({ provider: 'google', providerAccountId: sub });
    expect(await admin!.account.count({ where: { userId: user.id } })).toBe(0);

    await adapter.deleteUser!(user.id);
    expect(await admin!.user.count({ where: { id: user.id } })).toBe(0);
  });

  test('invitation accept (registerInvitedOAuthUser) creates the user', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const tenant = await admin!.tenant.create({ data: { name: `ng126 inviting ${RUN}`, slug: `inviting-${RUN}`, country: 'TR' } });
    created.tenants.add(tenant.id);
    const raw = `ng126-invite-${RUN}`;
    await admin!.invitation.create({
      data: {
        tenantId: tenant.id,
        email: mail('invited'),
        tokenHash: lib!.token.hashSecretToken(raw),
        expires: new Date(Date.now() + 86_400_000),
      },
    });
    const user = await lib!.accept.registerInvitedOAuthUser(app!, {
      user: verified({ email: mail('invited'), name: 'Invited' }),
      token: raw,
      locale: 'tr',
    });
    expect(await admin!.membership.count({ where: { userId: user.id, tenantId: tenant.id } })).toBe(1);
  });

  test('invite-code OAuth registration (registerOAuthUserWithInvite) creates the user', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const agency = await admin!.tenant.create({ data: { name: `ng126 agency ${RUN}`, slug: `agency-${RUN}`, country: 'TR', kind: 'AGENCY' } });
    created.tenants.add(agency.id);
    const creator = await plainUser('agency-owner');
    const code = await lib!.db.withTenantOn(admin!, agency.id, (tx) =>
      lib!.codes.createInviteCodeIn(tx, {
        tenantId: agency.id,
        createdBy: creator,
        expiresAt: new Date(Date.now() + 7 * 86_400_000),
      })
    );
    const user = await lib!.oauthReg.registerOAuthUserWithInvite(app!, {
      user: verified({ email: mail('coded'), name: 'Coded' }),
      code: code.code,
      locale: 'tr',
      province: null,
      readiness: null,
    });
    expect(await admin!.user.count({ where: { id: user.id } })).toBe(1);
    expect(await admin!.membership.count({ where: { userId: user.id } })).toBe(1);
  });

  test('credentials registration (authorize) creates the user', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const provider = lib!.auth.authConfig.providers.find(
      (p) => typeof p === 'object' && p !== null && 'id' in p && p.id === 'credentials'
    ) as { options?: { authorize?: (c: Record<string, string>) => Promise<unknown> } } | undefined;
    const authorize = provider?.options?.authorize;
    expect(authorize, 'credentials provider (DEMO_LOGIN_ENABLED=true)').toBeTypeOf('function');
    const out = (await authorize!({
      email: mail('creds'),
      acknowledgement: lib!.consent.registrationAcknowledgementToken(),
    })) as { id?: string } | null;
    expect(out?.id).toBeTruthy();
    expect(await admin!.user.count({ where: { email: mail('creds') } })).toBe(1);
  });

  test('deletion request and its cancellation update the subject row', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const userId = await plainUser('delreq');
    env.sessionUserId = userId;
    try {
      const requested = await lib!.deletion.requestAccountDeletion();
      expect(requested.success, JSON.stringify(requested)).toBe(true);
      expect((await admin!.user.findUniqueOrThrow({ where: { id: userId } })).deletionRequestedAt).not.toBeNull();
      const cancelled = await lib!.deletion.cancelAccountDeletion();
      expect(cancelled.success, JSON.stringify(cancelled)).toBe(true);
      expect((await admin!.user.findUniqueOrThrow({ where: { id: userId } })).deletionRequestedAt).toBeNull();
    } finally {
      env.sessionUserId = '';
    }
  });

  test('the erasure sweep (purgeDueUsers) deletes the subject and its Account', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const due = new Date(Date.now() - 40 * 86_400_000);
    const u = await admin!.user.create({
      data: { email: mail('sweep'), deletionRequestedAt: due, deletedAt: due, deletionReason: 'subject_request' },
    });
    await admin!.account.create({
      data: { userId: u.id, type: 'oidc', provider: 'google', providerAccountId: `sub-sweep-${RUN}` },
    });
    const out = await lib!.sweep.purgeDueUsers(30, { onlyUserIds: [u.id] });
    expect(out.purgedCount, JSON.stringify(out)).toBe(1);
    expect(await admin!.user.count({ where: { id: u.id } })).toBe(0);
    expect(await admin!.account.count({ where: { userId: u.id } })).toBe(0);
  });
});
