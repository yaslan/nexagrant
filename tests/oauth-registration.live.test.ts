import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PrismaClient } from '@prisma/client';

import { skipOrFailInCi, assertRlsSubjectRole, requireRlsTestUrl, requireTestEnv } from './helpers/live-db-role';
import { skipOrFailOnMissingDbObject } from './helpers/require-db-object';
import { AGENCY_INVITE_CODE_DDL_LOCK, UNKNOWN_INVITE_COUNTER_LOCK, withTestDbLock } from './helpers/test-db-lock';

/**
 * TASK-MUM676F010E9G (ADR-0006) — an OAuth registration, end to end through the
 * REAL Auth.js callback route with the app's own `authConfig` (signIn callback,
 * adapter, events), against a FAKE provider: a local HTTP server that plays
 * Google's token and userinfo endpoints. No real Google
 * credentials are involved (TASK-MULQM3LFB4KRA); the provider id is what the
 * app's rules key on, so the fake carries the real ids.
 *
 * The whole run is on `fabrika_app` (NOBYPASSRLS): the app's `prisma`
 * singleton is pointed at DATABASE_URL_RLS_TEST before anything imports it, so
 * the registration transaction has to satisfy the policies a deployment runs
 * under. The superuser connection only builds fixtures and reads ground truth.
 *
 * `next/headers` is replaced by an in-memory jar: it is where the server action
 * parks the signed invite cookie, and where the callback reads and deletes it.
 */

const env = vi.hoisted(() => {
  const admin = process.env.DATABASE_URL;
  const rls = process.env.DATABASE_URL_RLS_TEST;
  if (rls) process.env.DATABASE_URL = rls;
  // NG-531 — registers the credentials provider; `callback()` below replaces the providers anyway.
  process.env.DEMO_LOGIN_ENABLED = 'true';
  return { admin, rls };
});

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => void jar.set(name, value),
    delete: (name: string) => void jar.delete(name),
  }),
  headers: async () => new Headers(),
}));

const SUITE = 'oauth-registration.live';
const RUN = `oauth-${Date.now().toString(36)}`;

type Claims = Record<string, unknown> & { sub: string; email: string };
/** What the fake provider's userinfo endpoint answers next. */
let nextClaims: Claims | null = null;
let server: Server | undefined;
let base = '';

let admin: PrismaClient | undefined;
let authConfig: typeof import('../src/lib/auth')['authConfig'] | undefined;
let NextAuthFn: typeof import('next-auth').default | undefined;
let NextRequestCtor: typeof import('next/server').NextRequest | undefined;
let lib: {
  cookie: typeof import('../src/lib/agency/registration-invite-cookie');
  consent: typeof import('../src/lib/legal/consent-documents');
  codes: typeof import('../src/lib/agency/codes');
  db: typeof import('../src/lib/db');
  ack: typeof import('../src/lib/legal/registration-ack-cookie');
  province: typeof import('../src/lib/registration-province-cookie');
  readiness: typeof import('../src/lib/registration-readiness-cookie');
  invitation: typeof import('../src/lib/invitations/accept-cookie');
  token: typeof import('../src/lib/secret-token');
};

let ready = false;
let skipReason = '';
let agencyId = '';
const tenants: string[] = [];
const emails: string[] = [];

function fakeProvider(id: 'google' | 'microsoft-entra-id') {
  return {
    id,
    name: `Fake ${id}`,
    type: 'oauth' as const,
    clientId: 'fake-client',
    clientSecret: 'fake-secret',
    authorization: { url: `${base}/authorize`, params: {} },
    token: `${base}/token`,
    userinfo: `${base}/userinfo`,
    checks: ['none' as const],
    allowDangerousEmailAccountLinking: true,
    profile: (p: Claims) => ({ id: p.sub, email: p.email, name: (p.name as string) ?? null, image: null }),
  };
}

/**
 * One trip back from the provider: `GET /api/auth/callback/<id>?code=…`, the
 * request Google would redirect the browser to.
 */
async function callback(
  provider: 'google' | 'microsoft-entra-id',
  claims: Claims,
  /** NG-515 — a browser that is already signed in sends its session cookie along. */
  cookieHeader?: string
): Promise<{ status: number; location: string | null; sessionSet: boolean }> {
  nextClaims = claims;
  const { handlers } = NextAuthFn!({ ...authConfig!, providers: [fakeProvider(provider)] } as never);
  const req = new NextRequestCtor!(
    `http://localhost:3000/api/auth/callback/${provider}?code=fake-code`,
    cookieHeader ? { headers: { cookie: cookieHeader } } : undefined
  );
  const res = await handlers.GET(req);
  const setCookie = res.headers.getSetCookie?.() ?? [];
  return {
    status: res.status,
    location: res.headers.get('location'),
    sessionSet: setCookie.some((c) => c.includes('session-token=') && !c.includes('session-token=;')),
  };
}

/**
 * NG-515 — the session cookie Auth.js itself sets for `userId` on plain http
 * (the callback requests here are http://localhost): same name, same salt,
 * same secret, so Auth.js reads it back as a signed-in user.
 */
async function sessionCookieFor(userId: string, email: string): Promise<{ cookieName: string; value: string }> {
  const { encode } = await import('next-auth/jwt');
  const cookieName = 'authjs.session-token';
  const value = await encode({
    token: { sub: userId, id: userId, email },
    secret: process.env.AUTH_SECRET!,
    salt: cookieName,
  });
  return { cookieName, value };
}

function newEmail(tag: string): string {
  const e = `${RUN}-${tag}@example.com`;
  emails.push(e);
  return e;
}

/** The signed invite cookie exactly as `loginWithSocialAction` writes it. */
function parkInvite(code: string, acknowledgement: string, now = Date.now(), locale: 'tr' | 'en' = 'tr') {
  jar.clear();
  jar.set(
    lib.cookie.REGISTRATION_INVITE_COOKIE,
    lib.cookie.encodeRegistrationInvite({ code, acknowledgement, locale }, process.env.AUTH_SECRET!, now)
  );
}

async function makeCode(opts: { revoked?: boolean } = {}): Promise<{ id: string; code: string }> {
  const created = await lib.db.withTenantOn(admin!, agencyId, (tx) =>
    lib.codes.createInviteCodeIn(tx, {
      tenantId: agencyId,
      createdBy: `${RUN}-staff`,
      expiresAt: new Date(Date.now() + 30 * 86_400_000),
      label: RUN,
    })
  );
  if (opts.revoked) {
    await admin!.agencyInviteCode.update({ where: { id: created.id }, data: { revokedAt: new Date() } });
  }
  return created;
}

async function userByEmail(email: string) {
  return admin!.user.findUnique({
    where: { email },
    include: { memberships: { include: { tenant: true } }, accounts: true },
  });
}

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(env.rls, SUITE);
  if (!env.admin) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  // The Auth.js callback signs and verifies with it; without it the suite skips,
  // and in CI that skip was a false green of all its tests (İNCELEME-54 Y-1).
  const authSecret = requireTestEnv('AUTH_SECRET', SUITE);
  if (!rlsUrl || !env.admin || !authSecret) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL / AUTH_SECRET not set';
    return;
  }

  server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/token')) {
      res.end(JSON.stringify({ access_token: 'fake-access', token_type: 'bearer', expires_in: 3600 }));
      return;
    }
    if (req.url?.startsWith('/userinfo')) {
      res.end(JSON.stringify(nextClaims));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;

  lib = {
    cookie: await import('../src/lib/agency/registration-invite-cookie'),
    consent: await import('../src/lib/legal/consent-documents'),
    codes: await import('../src/lib/agency/codes'),
    db: await import('../src/lib/db'),
    ack: await import('../src/lib/legal/registration-ack-cookie'),
    province: await import('../src/lib/registration-province-cookie'),
    readiness: await import('../src/lib/registration-readiness-cookie'),
    invitation: await import('../src/lib/invitations/accept-cookie'),
    token: await import('../src/lib/secret-token'),
  };
  admin = lib.db.createDbClient(env.admin);
  let fnCount: number | undefined;
  try {
    await admin.$connect();
    const fn = await admin.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'redeem_agency_invite'`;
    fnCount = fn[0]?.n;
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  // Outside the try: inside it the gate's throw would be caught and turned into a skip (NG-350).
  if (fnCount !== 1) {
    skipReason = 'add-agency-invite-code.sql is not applied';
    skipOrFailOnMissingDbObject(SUITE, skipReason);
    return;
  }

  // The app's own client — the one the callback will use — must be the RLS subject.
  await assertRlsSubjectRole(lib.db.prisma, SUITE);

  ({ authConfig } = await import('../src/lib/auth'));
  NextAuthFn = (await import('next-auth')).default;
  NextRequestCtor = (await import('next/server')).NextRequest;

  const agency = await admin.tenant.create({
    data: { name: `${RUN} agency`, slug: `${RUN}-agency`, country: 'TR', kind: 'AGENCY' },
    select: { id: true },
  });
  agencyId = agency.id;
  tenants.push(agencyId);
  ready = true;
});

beforeEach((ctx) => {
  if (!ready) ctx.skip(skipReason);
  jar.clear();
});

afterAll(async () => {
  if (admin) {
    const users = await admin.user.findMany({
      where: { email: { in: emails } },
      select: { id: true, memberships: { select: { tenantId: true } } },
    });
    const ownTenants = users.flatMap((u) => u.memberships.map((m) => m.tenantId));
    await admin.tenant.deleteMany({ where: { id: { in: [...ownTenants, ...tenants] } } }).catch(() => {});
    await admin.user.deleteMany({ where: { email: { in: emails } } }).catch(() => {});
    await admin.$disconnect().catch(() => {});
  }
  await lib?.db.prisma.$disconnect().catch(() => {});
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

describe('OAuth registration with an agency invite code (fake provider, fabrika_app)', () => {
  test('Google: a code + addendum acknowledgement opens an account linked to the agency, with 3 consent rows', async () => {
    const { id: codeId, code } = await makeCode();
    const email = newEmail('google-ok');
    parkInvite(code, lib.consent.registrationAcknowledgementToken({ agency: true }));

    const res = await callback('google', { sub: `${RUN}-g1`, email, email_verified: true, name: 'Kodlu Kayıt' });

    expect(res.status).toBe(302);
    expect(res.location ?? '').not.toContain('error=');
    expect(res.sessionSet).toBe(true);

    const user = await userByEmail(email);
    expect(user).not.toBeNull();
    expect(user!.accounts.map((a) => a.provider)).toEqual(['google']);
    expect(user!.emailVerified).not.toBeNull(); // NG-587
    expect(user!.memberships).toHaveLength(1);
    const tenant = user!.memberships[0]!.tenant;
    expect(tenant.agencyId).toBe(agencyId);

    const consents = await admin!.consent.findMany({
      where: { userId: user!.id },
      orderBy: { documentId: 'asc' },
      select: { documentId: true, documentVersion: true, kind: true, tenantId: true },
    });
    expect(consents.map((c) => `${c.documentId}@${c.documentVersion}`).sort()).toEqual(
      [
        `agency-channel-addendum@${lib.consent.AGENCY_CHANNEL_ADDENDUM.version}`,
        `privacy-notice@${lib.consent.PRIVACY_NOTICE.version}`,
        `terms-of-service@${lib.consent.TERMS_OF_SERVICE.version}`,
      ].sort()
    );
    expect(consents.every((c) => c.tenantId === tenant.id)).toBe(true);

    const audit = await admin!.auditEvent.count({ where: { tenantId: tenant.id, type: 'agency.invite.redeemed' } });
    expect(audit).toBe(1);
    // One use, not two: the signIn probe rolled its use back.
    const row = await admin!.agencyInviteCode.findUniqueOrThrow({ where: { id: codeId }, select: { usedCount: true } });
    expect(row.usedCount).toBe(1);
    // Single use: the cookie is gone after the registration.
    expect(jar.has(lib.cookie.REGISTRATION_INVITE_COOKIE)).toBe(false);
  });

  // NG-536 Ö-2 — the agency-code branch (registerOAuthUserWithInvite) writes the
  // address too. Auth.js lowercases the provider address before the adapter, but
  // it does not trim it: a padded answer reaches the write and must be stored
  // trimmed and lower case, the form every later lookup matches on.
  test('Google answers padded and in mixed case with a valid code: the account is stored normalised', async () => {
    const { code } = await makeCode();
    const lower = newEmail('google-mixed-code');
    const mixed = lower.toUpperCase().replace(/@EXAMPLE\.COM$/, '@Example.COM');
    expect(mixed).not.toBe(lower);
    parkInvite(code, lib.consent.registrationAcknowledgementToken({ agency: true }));

    const res = await callback('google', { sub: `${RUN}-g5-mixed`, email: `  ${mixed}  `, email_verified: true });

    expect(res.sessionSet).toBe(true);
    const user = await userByEmail(lower);
    expect(user).not.toBeNull();
    expect(user!.email).toBe(lower);
    expect(user!.memberships).toHaveLength(1);
  });

  test('without the addendum in the acknowledgement: refused, no user', async () => {
    const { code } = await makeCode();
    const email = newEmail('no-addendum');
    parkInvite(code, lib.consent.registrationAcknowledgementToken());

    const res = await callback('google', { sub: `${RUN}-g2`, email, email_verified: true });
    expect(res.location).toMatch(/\/tr\/kayit\?error=disclosure_required$/);
    expect(res.sessionSet).toBe(false);
    expect(await userByEmail(email)).toBeNull();
  });

  test('no acknowledgement at all (no cookie): refused, no user', async () => {
    const email = newEmail('no-ack');
    const res = await callback('google', { sub: `${RUN}-g3`, email, email_verified: true });
    expect(res.location).toMatch(/\/tr\/kayit\?error=disclosure_required$/);
    expect(await userByEmail(email)).toBeNull();
  });

  test('an expired invite cookie: the one invite message, no user, code untouched', async () => {
    const { id: codeId, code } = await makeCode();
    const email = newEmail('expired');
    parkInvite(code, lib.consent.registrationAcknowledgementToken({ agency: true }), Date.now() - 16 * 60 * 1000);

    const res = await callback('google', { sub: `${RUN}-g4`, email, email_verified: true });
    expect(res.location).toMatch(/\/tr\/kayit\?error=invite_invalid$/);
    expect(await userByEmail(email)).toBeNull();
    const row = await admin!.agencyInviteCode.findUniqueOrThrow({ where: { id: codeId }, select: { usedCount: true } });
    expect(row.usedCount).toBe(0);
    expect(jar.has(lib.cookie.REGISTRATION_INVITE_COOKIE)).toBe(false);
  });

  test('an unknown code and a revoked code get the same message, no user, the refusal is counted', async () =>
    withTestDbLock(env.admin!, UNKNOWN_INVITE_COUNTER_LOCK, async () => {
      // fix-agency-invite-rejection-audit.sql: a known code's refusal is an
      // AuditEvent under its agency; an unknown one only bumps one shared
      // SystemAlert counter. That counter is put back exactly as found, under
      // the lock tests/agency-invite.live.test.ts takes for the same row
      // (TASK-MUN7B4ZIEBJML).
      const UNKNOWN_KEY = 'agency.invite.rejected.unknown';
      const counter = async () =>
        (
          await admin!.$queryRaw<Array<{ id: string; meta: Record<string, unknown> }>>`
            SELECT "id", "meta" FROM "SystemAlert"
             WHERE "level" = 'info' AND "source" = 'agency.invite' AND "resolvedAt" IS NULL
               AND "meta" ->> 'alertDedupeKey' = ${UNKNOWN_KEY}
             ORDER BY "createdAt" DESC LIMIT 1`
        )[0] ?? null;
      const repeats = (row: { meta: Record<string, unknown> } | null) =>
        row ? (typeof row.meta.alertRepeatCount === 'number' ? row.meta.alertRepeatCount : 1) : 0;

      const counterBefore = await counter();
      const agencyRejectionsBefore = await admin!.auditEvent.count({
        where: { tenantId: agencyId, type: 'agency.invite.rejected' },
      });
      const redirects: Array<string | null> = [];
      try {
        for (const [tag, code] of [
          ['unknown', 'ZZZZ-ZZZZ-ZZZZ'],
          ['revoked', (await makeCode({ revoked: true })).code],
        ] as const) {
          const email = newEmail(`bad-${tag}`);
          parkInvite(code, lib.consent.registrationAcknowledgementToken({ agency: true }));
          const res = await callback('google', { sub: `${RUN}-bad-${tag}`, email, email_verified: true });
          redirects.push(res.location);
          expect(res.sessionSet).toBe(false);
          expect(await userByEmail(email)).toBeNull();
        }
        expect(redirects[0]).toMatch(/\/tr\/kayit\?error=invite_invalid$/);
        expect(redirects[1]).toBe(redirects[0]);
        expect(repeats(await counter())).toBe(repeats(counterBefore) + 1);
        expect(
          await admin!.auditEvent.count({ where: { tenantId: agencyId, type: 'agency.invite.rejected' } })
        ).toBe(agencyRejectionsBefore + 1);
      } finally {
        const now = await counter();
        if (now && counterBefore === null) await admin!.systemAlert.delete({ where: { id: now.id } }).catch(() => {});
        else if (now && counterBefore)
          await admin!.systemAlert
            .update({ where: { id: counterBefore.id }, data: { meta: counterBefore.meta as object } })
            .catch(() => {});
      }
    }));

  test('linking to an existing account: refused without a verified e-mail, linked with one; a code is ignored', async () => {
    const email = newEmail('link');
    const existing = await admin!.user.create({ data: { email, name: 'Existing' } });

    const refused = await callback('google', { sub: `${RUN}-g5`, email, email_verified: false });
    expect(refused.location).toMatch(/\/tr\/giris\?error=email_unverified$/);
    expect(await admin!.account.count({ where: { userId: existing.id } })).toBe(0);

    // Entra was removed (ADR-0006, 29.09): a login under its id links nothing.
    const entraPlain = await callback('microsoft-entra-id', { sub: `${RUN}-m5`, email });
    expect(entraPlain.location).toMatch(/\/tr\/giris\?error=email_unverified$/);
    expect(await admin!.account.count({ where: { userId: existing.id } })).toBe(0);

    const { id: codeId, code } = await makeCode();
    parkInvite(code, lib.consent.registrationAcknowledgementToken({ agency: true }));
    const linked = await callback('google', { sub: `${RUN}-g5`, email, email_verified: true });
    expect(linked.location ?? '').not.toContain('error=');
    expect(linked.sessionSet).toBe(true);
    const after = await userByEmail(email);
    expect(after!.id).toBe(existing.id);
    expect(after!.accounts.map((a) => a.provider)).toEqual(['google']);
    // No tenant made for an existing user, and the code was not used.
    expect(after!.memberships).toHaveLength(0);
    const row = await admin!.agencyInviteCode.findUniqueOrThrow({ where: { id: codeId }, select: { usedCount: true } });
    expect(row.usedCount).toBe(0);
  });

  /**
   * NG-515 — 08.12 production: A was signed in, B ("Sign in with Google" with
   * another Google account) was linked to A, and B opened A's account from
   * then on. Auth.js links a new OAuth account to whoever the session cookie
   * names (handleLoginOrRegister), so the session is put on the request (what
   * Auth.js reads) and in the cookie jar (what the signIn callback reads) —
   * in a real request they are the same cookie.
   */
  test('NG-515: signed in as A, Google account B with another address is refused and no Account row is written', async () => {
    const emailA = newEmail('ng515-a');
    const emailB = newEmail('ng515-b');
    const a = await admin!.user.create({ data: { email: emailA, name: 'Signed In A' } });
    const { cookieName, value } = await sessionCookieFor(a.id, emailA);
    jar.set(cookieName, value);
    // B passes every registration rule (ticked notice, verified address), so
    // only the signed-in session can stop the link — as on 08.12.
    jar.set(lib.ack.REGISTRATION_ACK_COOKIE, lib.consent.registrationAcknowledgementToken());

    const res = await callback(
      'google',
      { sub: `${RUN}-ng515-b`, email: emailB, email_verified: true, name: 'Other B' },
      `${cookieName}=${value}`
    );
    console.log(
      `NG-515 signed-in other account: ${res.status} ${res.location}; ` +
        `Account rows on A: ${await admin!.account.count({ where: { userId: a.id } })}`
    );

    expect(res.location).toMatch(/\/tr\/giris\?error=signed_in_as_other$/);
    expect(res.sessionSet).toBe(false);
    expect(await admin!.account.count({ where: { userId: a.id } })).toBe(0);
    expect(
      await admin!.account.count({ where: { provider: 'google', providerAccountId: `${RUN}-ng515-b` } })
    ).toBe(0);
    // No account for B was opened behind the refusal either.
    expect(await userByEmail(emailB)).toBeNull();
  });

  test('NG-515: signed in as A, a Google account with A\'s own verified address still links to A', async () => {
    const emailA = newEmail('ng515-same');
    const a = await admin!.user.create({ data: { email: emailA, name: 'Signed In A' } });
    const { cookieName, value } = await sessionCookieFor(a.id, emailA);
    jar.set(cookieName, value);

    const res = await callback(
      'google',
      { sub: `${RUN}-ng515-same`, email: emailA, email_verified: true },
      `${cookieName}=${value}`
    );
    expect(res.location ?? '').not.toContain('error=');
    expect(res.sessionSet).toBe(true);
    const after = await userByEmail(emailA);
    expect(after!.accounts.map((acc) => [acc.provider, acc.providerAccountId])).toEqual([
      ['google', `${RUN}-ng515-same`],
    ]);
  });

  /**
   * NG-517 (NG-515 Ö-1) — A is signed in, and B's Google account is already
   * linked to B (its own user). The provider account exists, so the earlier
   * `accountExists` return used to let it through to Auth.js, which refused it
   * with OAuthAccountNotLinked: the wrong message ("another sign-in method").
   * The right one is signed_in_as_other, and nothing is written either way.
   */
  test('NG-517: signed in as A, B\'s Google account already linked to B → signed_in_as_other, no rows', async () => {
    const emailA = newEmail('ng517-a');
    const emailB = newEmail('ng517-b');
    const subB = `${RUN}-ng517-b`;
    const a = await admin!.user.create({ data: { email: emailA, name: 'Signed In A' } });
    const b = await admin!.user.create({
      data: { email: emailB, name: 'Owner B', accounts: { create: { type: 'oauth', provider: 'google', providerAccountId: subB } } },
    });
    const { cookieName, value } = await sessionCookieFor(a.id, emailA);
    jar.set(cookieName, value);
    jar.set(lib.ack.REGISTRATION_ACK_COOKIE, lib.consent.registrationAcknowledgementToken());
    // Counts are scoped to this run's rows (RUN prefix): the suite's files run in
    // parallel on one database, so a global count moves under another file's cleanup.
    const runAccounts = () => admin!.account.count({ where: { providerAccountId: { startsWith: RUN } } });
    const runUsers = () => admin!.user.count({ where: { email: { startsWith: RUN } } });
    const accountsBefore = await runAccounts();
    const usersBefore = await runUsers();

    const res = await callback('google', { sub: subB, email: emailB, email_verified: true, name: 'Owner B' }, `${cookieName}=${value}`);
    console.log(
      `NG-517 signed-in, B-linked account: ${res.status} ${res.location}; ` +
        `Account rows on A: ${await admin!.account.count({ where: { userId: a.id } })}`
    );

    expect(res.location).toMatch(/\/tr\/giris\?error=signed_in_as_other$/);
    expect(res.sessionSet).toBe(false);
    expect(await admin!.account.count({ where: { userId: a.id } })).toBe(0);
    expect(await runAccounts()).toBe(accountsBefore);
    expect(await runUsers()).toBe(usersBefore);
    // B's own link is untouched and still points at B.
    const linkB = await admin!.account.findUniqueOrThrow({
      where: { provider_providerAccountId: { provider: 'google', providerAccountId: subB } },
      select: { userId: true },
    });
    expect(linkB.userId).toBe(b.id);
  });

  test('NG-517: signed in as B, B\'s own linked Google account still signs B in', async () => {
    const emailB = newEmail('ng517-own');
    const subB = `${RUN}-ng517-own`;
    const b = await admin!.user.create({
      data: { email: emailB, name: 'Owner B', accounts: { create: { type: 'oauth', provider: 'google', providerAccountId: subB } } },
    });
    const { cookieName, value } = await sessionCookieFor(b.id, emailB);
    jar.set(cookieName, value);

    const res = await callback('google', { sub: subB, email: emailB, email_verified: true, name: 'Owner B' }, `${cookieName}=${value}`);
    expect(res.location ?? '').not.toContain('error=');
    expect(res.sessionSet).toBe(true);
    expect(await admin!.account.count({ where: { userId: b.id } })).toBe(1);
  });

  test('without a code, a plain acknowledgement still registers (2 consent rows, no agency)', async () => {
    const email = newEmail('plain');
    jar.set(lib.ack.REGISTRATION_ACK_COOKIE, lib.consent.registrationAcknowledgementToken());
    const res = await callback('google', { sub: `${RUN}-g6`, email, email_verified: true });
    expect(res.location ?? '').not.toContain('error=');
    const user = await userByEmail(email);
    expect(user?.memberships[0]?.tenant.agencyId).toBeNull();
    const docs = await admin!.consent.findMany({ where: { userId: user!.id }, select: { documentId: true } });
    expect(docs.map((d) => d.documentId).sort()).toEqual(['privacy-notice', 'terms-of-service']);
    expect(jar.has(lib.ack.REGISTRATION_ACK_COOKIE)).toBe(false);
    // NG-587: the row says when the address was verified (Auth.js itself passes null).
    expect(user!.emailVerified).not.toBeNull();
  });

  // NG-587 (owner decision 19.12) — whoever shows up first with an address Google did not verify
  // would own the account, and the real owner would later be linked to that same user.
  const rowsOf = async (email: string, sub: string) => ({
    users: await admin!.user.count({ where: { email } }),
    accounts: await admin!.account.count({ where: { providerAccountId: sub } }),
  });

  test('NG-587: plain registration with an unverified address: refused, no user, no account; the real owner then registers', async () => {
    const email = newEmail('ng587-plain');
    jar.set(lib.ack.REGISTRATION_ACK_COOKIE, lib.consent.registrationAcknowledgementToken());
    const squatter = `${RUN}-ng587-squatter`;
    const refused = await callback('google', { sub: squatter, email, email_verified: false });
    expect(refused.location).toMatch(/\/tr\/kayit\?error=signup_email_unverified$/);
    expect(refused.sessionSet).toBe(false);
    expect(await rowsOf(email, squatter)).toEqual({ users: 0, accounts: 0 });
    expect(jar.has(lib.ack.REGISTRATION_ACK_COOKIE)).toBe(false);

    jar.set(lib.ack.REGISTRATION_ACK_COOKIE, lib.consent.registrationAcknowledgementToken());
    const owner = `${RUN}-ng587-owner`;
    const ok = await callback('google', { sub: owner, email, email_verified: true });
    expect(ok.sessionSet).toBe(true);
    expect((await userByEmail(email))!.accounts.map((a) => a.providerAccountId)).toEqual([owner]);
  });

  test('NG-587: agency-code registration with an unverified address: refused, no rows, the code is not used', async () => {
    const { id: codeId, code } = await makeCode();
    const email = newEmail('ng587-code');
    const sub = `${RUN}-ng587-code`;
    parkInvite(code, lib.consent.registrationAcknowledgementToken({ agency: true }));
    const refused = await callback('google', { sub, email, email_verified: false });
    expect(refused.location).toMatch(/\/tr\/kayit\?error=signup_email_unverified$/);
    expect(refused.sessionSet).toBe(false);
    expect(await rowsOf(email, sub)).toEqual({ users: 0, accounts: 0 });
    const row = await admin!.agencyInviteCode.findUniqueOrThrow({ where: { id: codeId }, select: { usedCount: true } });
    expect(row.usedCount).toBe(0);
    expect(jar.has(lib.cookie.REGISTRATION_INVITE_COOKIE)).toBe(false);
  });

  // The write's own check: signIn is bypassed here, as if its rule had been loosened.
  test('NG-587: signIn marks the user only when Google verified the address, even when it lets the login in', async () => {
    const { isProviderVerified } = await import('../src/lib/provider-verified-email');
    const email = newEmail('ng587-mark');
    const sub = `${RUN}-ng587-mark`;
    await admin!.user.create({
      data: { email, accounts: { create: { type: 'oauth', provider: 'google', providerAccountId: sub } } },
    });
    const signIn = authConfig!.callbacks!.signIn! as unknown as (p: object) => Promise<unknown>;
    for (const email_verified of [false, true]) {
      const user = { id: sub, email };
      const account = { type: 'oauth', provider: 'google', providerAccountId: sub };
      expect(await signIn({ user, account, profile: { sub, email, email_verified } })).toBe(true); // a returning login
      expect(isProviderVerified(user)).toBe(email_verified);
    }
  });

  test('NG-587: adapter createUser without the proof writes no row on the plain, agency-code and invitation path', async () => {
    const email = newEmail('ng587-adapter');
    const { raw, hash } = lib.token.issueSecretToken();
    const invitation = await admin!.invitation.create({
      data: { email, tenantId: agencyId, tokenHash: hash, role: 'WRITER', expires: new Date(Date.now() + 86_400_000) },
    });
    const { id: codeId, code } = await makeCode();
    for (const park of [
      () => jar.clear(),
      () => parkInvite(code, lib.consent.registrationAcknowledgementToken({ agency: true })),
      () => {
        jar.clear();
        jar.set(lib.invitation.INVITATION_ACCEPT_COOKIE, lib.invitation.encodeParkedInvitation({ token: raw, locale: 'tr' }));
      },
    ]) {
      park();
      await expect(
        authConfig!.adapter!.createUser!({ id: 'unused', email, emailVerified: new Date() })
      ).rejects.toThrow(/did not verify/);
      expect(await userByEmail(email)).toBeNull();
      expect(jar.has(lib.cookie.REGISTRATION_INVITE_COOKIE)).toBe(false);
    }
    expect((await admin!.invitation.findUniqueOrThrow({ where: { id: invitation.id } })).acceptedAt).toBeNull();
    const row = await admin!.agencyInviteCode.findUniqueOrThrow({ where: { id: codeId }, select: { usedCount: true } });
    expect(row.usedCount).toBe(0);
  });
});

/**
 * İNCELEME-12 Ö-1 (TASK-MUM74FUB1DRCM) — the province and scorecard cookies are
 * single use, and Auth.js's own sign-in page no longer starts a flow past
 * loginWithSocialAction.
 */
describe('registration choice cookies are single use (İNCELEME-12 Ö-1)', () => {
  const READINESS = 'municipality.012120201012120';

  function parkChoices() {
    jar.set(lib.province.REGISTRATION_PROVINCE_COOKIE, encodeURIComponent('Ankara'));
    jar.set(lib.readiness.REGISTRATION_READINESS_COOKIE, READINESS);
  }
  const choicesLeft = () =>
    [lib.province.REGISTRATION_PROVINCE_COOKIE, lib.readiness.REGISTRATION_READINESS_COOKIE].filter((n) => jar.has(n));

  test('shared browser: A parks a result, B registers, C registers next — only B gets it', async () => {
    // A ticked the box and gave up at Google's consent screen: the cookies
    // are parked, no account exists.
    parkChoices();

    // B registers in the same browser within 15 minutes.
    const b = newEmail('choice-b');
    jar.set(lib.ack.REGISTRATION_ACK_COOKIE, lib.consent.registrationAcknowledgementToken());
    const resB = await callback('google', { sub: `${RUN}-cb`, email: b, email_verified: true });
    expect(resB.location ?? '').not.toContain('error=');
    const tenantB = (await userByEmail(b))!.memberships[0]!.tenant;
    expect(tenantB.province).toBe('Ankara');
    expect((tenantB.settings as { readiness?: { code: string } }).readiness?.code).toBe(READINESS);
    expect(choicesLeft()).toEqual([]);

    // C registers next, without choosing anything: nothing carries over.
    const c = newEmail('choice-c');
    jar.set(lib.ack.REGISTRATION_ACK_COOKIE, lib.consent.registrationAcknowledgementToken());
    const resC = await callback('google', { sub: `${RUN}-cc`, email: c, email_verified: true });
    expect(resC.location ?? '').not.toContain('error=');
    const tenantC = (await userByEmail(c))!.memberships[0]!.tenant;
    expect(tenantC.province).toBeNull();
    expect((tenantC.settings as { readiness?: unknown }).readiness).toBeUndefined();
  });

  test('invite-code registration: the choices land on the tenant and the cookies are gone', async () => {
    const { code } = await makeCode();
    const email = newEmail('choice-invite');
    parkInvite(code, lib.consent.registrationAcknowledgementToken({ agency: true }));
    parkChoices();
    const res = await callback('google', { sub: `${RUN}-ci`, email, email_verified: true });
    expect(res.location ?? '').not.toContain('error=');
    const tenant = (await userByEmail(email))!.memberships[0]!.tenant;
    expect(tenant.agencyId).toBe(agencyId);
    expect(tenant.province).toBe('Ankara');
    expect(choicesLeft()).toEqual([]);
  });

  test('a refused invite registration spends them too', async () => {
    const email = newEmail('choice-refused');
    parkInvite('ZZZZ-ZZZZ-ZZZZ', lib.consent.registrationAcknowledgementToken());
    parkChoices();
    // Refused in the signIn callback (no addendum): the adapter never runs.
    const res = await callback('google', { sub: `${RUN}-cr`, email, email_verified: true });
    expect(res.location).toMatch(/error=disclosure_required$/);
    expect(await userByEmail(email)).toBeNull();
    expect(choicesLeft()).toEqual([]);
  });

  test('linking to an existing account spends them', async () => {
    const email = newEmail('choice-link');
    await admin!.user.create({ data: { email, name: 'Existing' } });
    parkChoices();
    const res = await callback('google', { sub: `${RUN}-cl`, email, email_verified: true });
    expect(res.location ?? '').not.toContain('error=');
    expect(choicesLeft()).toEqual([]);
  });

  test("Auth.js's own sign-in page redirects to /tr/giris", async () => {
    const { handlers } = NextAuthFn!({ ...authConfig!, providers: [fakeProvider('google')] } as never);
    const res = await handlers.GET(new NextRequestCtor!('http://localhost:3000/api/auth/signin'));
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location')!, 'http://localhost:3000').pathname).toBe('/tr/giris');
  });
});

/**
 * İNCELEME-13 B-1 (crw-fb, TASK-MUM74TE5F3K44) — the plain acknowledgement
 * cookie belongs to the one registration it was ticked for. It used to be only
 * set on a ticked start and only cleared by a registration, so a tick parked by
 * somebody who gave up at Google's consent screen registered the next person
 * in that browser as having read the notice.
 *
 * The starts go through the app's own server action; its `signIn` is the real
 * one and leaves for the (real, unconfigured) provider by throwing, which is
 * all these tests need from it — the cookie work happens before that.
 */
describe('acknowledgement cookie is spent by every OAuth outcome (İNCELEME-13 B-1)', () => {
  let action: typeof import('../src/lib/actions/auth');
  const ackParked = () => jar.has(lib.ack.REGISTRATION_ACK_COOKIE);
  const parkAck = () => jar.set(lib.ack.REGISTRATION_ACK_COOKIE, lib.consent.registrationAcknowledgementToken());

  beforeAll(async () => {
    if (!ready) return;
    action = await import('../src/lib/actions/auth');
  });

  test("crw-fb's scenario: A ticks and gives up, B starts unticked with a new Google account — refused, no user, no consent", async () => {
    // A: /kayit, box ticked, Google, gives up at Google's consent screen.
    await action.loginWithSocialAction('google', '/tr/dashboard', lib.consent.registrationAcknowledgementToken()).catch(() => {});
    expect(ackParked()).toBe(true);

    // B: same browser, "Giriş Yap" tab (no box), a Google account with no user yet.
    await action.loginWithSocialAction('google', '/tr/dashboard', undefined).catch(() => {});
    expect(ackParked()).toBe(false);

    const email = newEmail('b1-stale');
    const res = await callback('google', { sub: `${RUN}-b1`, email, email_verified: true });
    expect(res.location).toMatch(/\/tr\/kayit\?error=disclosure_required$/);
    expect(res.sessionSet).toBe(false);
    // No user, so nobody for a consent row to name.
    expect(await userByEmail(email)).toBeNull();
  });

  test('a returning login spends a parked tick (it was not ticked for this person)', async () => {
    const email = newEmail('b1-return');
    parkAck();
    const first = await callback('google', { sub: `${RUN}-b1r`, email, email_verified: true });
    expect(first.location ?? '').not.toContain('error=');
    expect(ackParked()).toBe(false);

    // Signs in again, having ticked the box on /kayit by mistake: allowed, tick spent.
    parkAck();
    const again = await callback('google', { sub: `${RUN}-b1r`, email, email_verified: true });
    expect(again.location ?? '').not.toContain('error=');
    expect(ackParked()).toBe(false);

    // …so the next new account in this browser is refused.
    const next = newEmail('b1-after-return');
    const res = await callback('google', { sub: `${RUN}-b1n`, email: next, email_verified: true });
    expect(res.location).toMatch(/error=disclosure_required$/);
    expect(await userByEmail(next)).toBeNull();
  });

  test('linking to an existing address spends it, and so does a refused link', async () => {
    const email = newEmail('b1-link');
    const existing = await admin!.user.create({ data: { email, name: 'Existing' } });
    parkAck();
    const refused = await callback('google', { sub: `${RUN}-b1l`, email, email_verified: false });
    expect(refused.location).toMatch(/error=email_unverified$/);
    expect(ackParked()).toBe(false);

    parkAck();
    const linked = await callback('google', { sub: `${RUN}-b1l`, email, email_verified: true });
    expect(linked.location ?? '').not.toContain('error=');
    expect(ackParked()).toBe(false);
    // The existing user got no consent rows from somebody else's tick.
    expect(await admin!.consent.count({ where: { userId: existing.id } })).toBe(0);
  });

  test('an invite registration spends a stray plain tick as well', async () => {
    const { code } = await makeCode();
    const email = newEmail('b1-invite');
    parkInvite(code, lib.consent.registrationAcknowledgementToken({ agency: true }));
    parkAck();
    const res = await callback('google', { sub: `${RUN}-b1i`, email, email_verified: true });
    expect(res.location ?? '').not.toContain('error=');
    expect(ackParked()).toBe(false);
  });

  test('Ö-1: an invite registration records the consent in the language it was read in', async () => {
    const { code } = await makeCode();
    const email = newEmail('b1-invite-en');
    parkInvite(code, lib.consent.registrationAcknowledgementToken({ agency: true }), Date.now(), 'en');
    const res = await callback('google', { sub: `${RUN}-b1e`, email, email_verified: true });
    expect(res.location ?? '').not.toContain('error=');
    const user = await userByEmail(email);
    const rows = await admin!.consent.findMany({ where: { userId: user!.id }, select: { locale: true } });
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.locale === 'en')).toBe(true);
  });
});

/**
 * İNCELEME-14 Ö-1 (crw-fb, TASK-MUMAC8JELIZ5H) — the code dies between the
 * signIn probe and the adapter (revoked, expired or its agency gone in that
 * window). The signIn callback let the sign-in through, so `events.createUser`
 * never runs and only the adapter's own clear spends the choice cookies (M2).
 *
 * The race is made deterministic, not timed: a trigger bound to this one code
 * lets the first UPDATE (the probe, rolled back) through and skips the second
 * (the adapter's redeem), which then finds no usable code, exactly as a code
 * killed in between. The trigger only fires for this test's code id and is
 * dropped in `finally`, so a live test running alongside is not affected.
 */
describe("crw-fb M2: adapter throws after the signIn probe", () => {
  /** Runs `fn` while `id`'s code passes the signIn probe but is dead for the adapter. */
  async function withCodeDyingAfterProbe(
    id: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    const tag = `${RUN.replace(/[^a-zA-Z0-9]/g, "_").toLowerCase()}_${id.slice(-6).toLowerCase()}`;
    // The trigger DDL locks the whole table: tests/agency-invite.live.test.ts
    // keeps its lock_timeout test out of the way (TASK-MUN7B4ZIEBJML).
    await withTestDbLock(env.admin!, AGENCY_INVITE_CODE_DDL_LOCK, async () => {
      await admin!.$executeRawUnsafe(
        `CREATE SEQUENCE IF NOT EXISTS crw_m2_${tag}`,
      );
      await admin!
        .$executeRawUnsafe(`CREATE OR REPLACE FUNCTION crw_m2_${tag}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF nextval('crw_m2_${tag}') > 1 THEN RETURN NULL; END IF; RETURN NEW; END $$`);
      await admin!
        .$executeRawUnsafe(`CREATE TRIGGER crw_m2_${tag} BEFORE UPDATE ON "AgencyInviteCode"
        FOR EACH ROW WHEN (NEW."id" = '${id}') EXECUTE FUNCTION crw_m2_${tag}()`);
      try {
        await fn();
      } finally {
        await admin!.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS crw_m2_${tag} ON "AgencyInviteCode"`,
        );
        await admin!.$executeRawUnsafe(`DROP FUNCTION IF EXISTS crw_m2_${tag}()`);
        await admin!.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS crw_m2_${tag}`);
      }
    });
  }

  /** The browser following Auth.js's error redirect to `pages.error`. */
  async function followErrorPage(location: string | null): Promise<string> {
    const url = new URL(location!, "http://localhost:3000");
    expect(url.pathname).toBe("/api/auth/hata");
    const { GET } = await import("../src/app/api/auth/hata/route");
    const res = await GET(new NextRequestCtor!(url));
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("location")!);
    return `${to.pathname}${to.search}`;
  }

  test("code dies between probe and adapter: choice cookies are spent", async () => {
    const { id, code } = await makeCode();
    await withCodeDyingAfterProbe(id, async () => {
      const email = newEmail("crw-m2");
      parkInvite(
        code,
        lib.consent.registrationAcknowledgementToken({ agency: true }),
      );
      jar.set(
        lib.province.REGISTRATION_PROVINCE_COOKIE,
        encodeURIComponent("Ankara"),
      );
      jar.set(
        lib.readiness.REGISTRATION_READINESS_COOKIE,
        "municipality.012120201012120",
      );
      const res = await callback("google", {
        sub: `${RUN}-m2`,
        email,
        email_verified: true,
      });
      expect(await userByEmail(email)).toBeNull();
      expect(
        [
          lib.province.REGISTRATION_PROVINCE_COOKIE,
          lib.readiness.REGISTRATION_READINESS_COOKIE,
        ].filter((n) => jar.has(n)),
      ).toEqual([]);
      expect(res.sessionSet).toBe(false);
    });
  });

  test("K-1: the registration that loses the race gets invite_invalid, not the Configuration page", async () => {
    for (const locale of ["tr", "en"] as const) {
      const { id, code } = await makeCode();
      await withCodeDyingAfterProbe(id, async () => {
        const email = newEmail(`k1-race-${locale}`);
        parkInvite(
          code,
          lib.consent.registrationAcknowledgementToken({ agency: true }),
          Date.now(),
          locale,
        );
        const res = await callback("google", {
          sub: `${RUN}-k1-${locale}`,
          email,
          email_verified: true,
        });
        console.log(`K-1 race (${locale}): ${res.location}`);
        expect(await userByEmail(email)).toBeNull();
        expect(await followErrorPage(res.location)).toBe(
          `/${locale}/kayit?error=invite_invalid`,
        );
        // Single use: the note is gone once the error page has read it.
        expect(jar.has(lib.cookie.REGISTRATION_REFUSAL_COOKIE)).toBe(false);
      });
    }
  });

  test("K-1: any other Auth.js error lands on the login card, not the English Configuration page", async () => {
    jar.clear();
    const { handlers } = NextAuthFn!({
      ...authConfig!,
      providers: [fakeProvider("google")],
    } as never);
    const res = await handlers.GET(
      new NextRequestCtor!(
        "http://localhost:3000/api/auth/error?error=Configuration",
      ),
    );
    expect(res.status).toBe(302);
    expect(await followErrorPage(res.headers.get("location"))).toBe(
      "/tr/giris?error=Configuration",
    );

    // A crafted code does not reach the page as text: only a plain word passes.
    expect(await followErrorPage("/api/auth/hata?error=%3Cscript%3E")).toBe(
      "/tr/giris?error=Configuration",
    );
  });
});

/**
 * NG-531 — invite-only sign-up. Agency codes are closed too (owner decision 10.12:
 * "ajans kodu da kapalı"): the code is valid, the registration is refused anyway,
 * and the use is not consumed.
 */
describe('invite-only sign-up (SIGNUP_INVITE_ONLY)', () => {
  type Authorize = (c: Record<string, string>) => Promise<unknown>;
  let appEnv: typeof import('../src/lib/env')['env'] | undefined;
  let before: 'true' | 'false' | undefined;

  beforeAll(async () => {
    if (!ready) return;
    appEnv = (await import('../src/lib/env')).env;
    before = appEnv.SIGNUP_INVITE_ONLY;
    appEnv.SIGNUP_INVITE_ONLY = 'true';
  });

  afterAll(() => {
    if (appEnv) appEnv.SIGNUP_INVITE_ONLY = before;
  });

  function credentialsAuthorize(): Authorize {
    const provider = authConfig!.providers.find(
      (p) => typeof p === 'object' && p !== null && 'id' in p && p.id === 'credentials'
    ) as { options?: { authorize?: Authorize } } | undefined;
    expect(provider?.options?.authorize, 'credentials provider (DEMO_LOGIN_ENABLED=true)').toBeTypeOf('function');
    return provider!.options!.authorize!;
  }

  const usedCount = async (id: string) =>
    (await admin!.agencyInviteCode.findUniqueOrThrow({ where: { id }, select: { usedCount: true } })).usedCount;

  test('Google with a valid agency code: signup_closed, no user, the code is not consumed', async () => {
    const { id: codeId, code } = await makeCode();
    const email = newEmail('closed-google');
    parkInvite(code, lib.consent.registrationAcknowledgementToken({ agency: true }));

    const res = await callback('google', { sub: `${RUN}-closed-g`, email, email_verified: true });

    expect(res.location).toMatch(/\/tr\/kayit\?error=signup_closed$/);
    expect(res.sessionSet).toBe(false);
    expect(await userByEmail(email)).toBeNull();
    expect(await usedCount(codeId)).toBe(0);
  });

  test('credentials: a new address is refused, with or without an agency code', async () => {
    const authorize = credentialsAuthorize();
    const { id: codeId, code } = await makeCode();
    const plain = newEmail('closed-creds');
    const coded = newEmail('closed-creds-code');

    expect(
      await authorize({ email: plain, acknowledgement: lib.consent.registrationAcknowledgementToken() })
    ).toBeNull();
    expect(
      await authorize({
        email: coded,
        inviteCode: code,
        acknowledgement: lib.consent.registrationAcknowledgementToken({ agency: true }),
      })
    ).toBeNull();

    expect(await userByEmail(plain)).toBeNull();
    expect(await userByEmail(coded)).toBeNull();
    expect(await usedCount(codeId)).toBe(0);
  });

  test('credentials: an existing address still signs in', async () => {
    const email = newEmail('closed-existing');
    const existing = await admin!.user.create({ data: { email, name: 'Existing' } });

    expect(await credentialsAuthorize()({ email })).toMatchObject({ id: existing.id });
  });

  // NG-536 (crw2 Ö-1 gap) — the invited person still gets in while the flag is on:
  // the real readInvitationForSignIn reads the parked invitation, the signIn
  // callback and the adapter let it through, and the invitation's own tenant
  // is the one joined. The invitation address is stored in mixed case and
  // Google answers in lower case (NG-536 F3): the match must not care.
  test('invited address, flag on: the real invitation read lets the registration through into the inviting tenant', async () => {
    const tenant = await admin!.tenant.create({
      data: { name: `${RUN} invited`, slug: `${RUN}-invited`, country: 'TR' },
      select: { id: true },
    });
    tenants.push(tenant.id);
    const address = `${RUN}-Davetli@Example.COM`;
    const lower = address.toLowerCase();
    emails.push(lower);
    const { raw, hash } = lib.token.issueSecretToken();
    await admin!.invitation.create({
      data: {
        email: address,
        tenantId: tenant.id,
        tokenHash: hash,
        role: 'WRITER',
        expires: new Date(Date.now() + 7 * 86_400_000),
        acceptedAt: null,
      },
    });
    jar.set(
      lib.invitation.INVITATION_ACCEPT_COOKIE,
      lib.invitation.encodeParkedInvitation({ token: raw, locale: 'tr' })
    );
    jar.set(lib.ack.REGISTRATION_ACK_COOKIE, lib.consent.registrationAcknowledgementToken());

    const res = await callback('google', { sub: `${RUN}-invited-g`, email: lower, email_verified: true });

    expect(res.sessionSet).toBe(true);
    const user = await userByEmail(lower);
    expect(user).not.toBeNull();
    expect(user!.memberships.map((m) => m.tenantId)).toEqual([tenant.id]);
  });

  // NG-536 Ö-2 — the invitation branch (registerInvitedOAuthUser) writes the address
  // too. The invitation is stored lower case, Google answers in mixed case: the
  // account must be stored lower case, or the later plain lookup finds nothing.
  test('invited, provider answers padded and in mixed case: the account is stored normalised', async () => {
    const tenant = await admin!.tenant.create({
      data: { name: `${RUN} invited mixed`, slug: `${RUN}-invited-mixed`, country: 'TR' },
      select: { id: true },
    });
    tenants.push(tenant.id);
    const lower = newEmail('invite-mixed');
    const mixed = lower.toUpperCase().replace(/@EXAMPLE\.COM$/, '@Example.COM');
    expect(mixed).not.toBe(lower);
    const { raw, hash } = lib.token.issueSecretToken();
    await admin!.invitation.create({
      data: {
        email: lower,
        tenantId: tenant.id,
        tokenHash: hash,
        role: 'WRITER',
        expires: new Date(Date.now() + 7 * 86_400_000),
        acceptedAt: null,
      },
    });
    jar.clear();
    jar.set(
      lib.invitation.INVITATION_ACCEPT_COOKIE,
      lib.invitation.encodeParkedInvitation({ token: raw, locale: 'tr' })
    );
    jar.set(lib.ack.REGISTRATION_ACK_COOKIE, lib.consent.registrationAcknowledgementToken());

    const res = await callback('google', { sub: `${RUN}-invited-mixed-g`, email: `  ${mixed}  `, email_verified: true });

    expect(res.sessionSet).toBe(true);
    const user = await userByEmail(lower);
    expect(user).not.toBeNull();
    expect(user!.email).toBe(lower);
    expect(user!.memberships.map((m) => m.tenantId)).toEqual([tenant.id]);
  });

  // NG-536 Ö-2 — the two write functions, called directly (no Auth.js in front),
  // with a padded mixed-case address: each must store it trimmed and lower case.
  test('registerInvitedOAuthUser and registerOAuthUserWithInvite write the address normalised', async () => {
    const { registerInvitedOAuthUser } = await import('../src/lib/invitations/accept');
    const { registerOAuthUserWithInvite } = await import('../src/lib/oauth-registration');

    const tenant = await admin!.tenant.create({
      data: { name: `${RUN} direct invited`, slug: `${RUN}-direct-invited`, country: 'TR' },
      select: { id: true },
    });
    tenants.push(tenant.id);
    const invitedLower = newEmail('direct-invited');
    const invitedMixed = invitedLower.toUpperCase().replace(/@EXAMPLE\.COM$/, '@Example.COM');
    const { raw, hash } = lib.token.issueSecretToken();
    await admin!.invitation.create({
      data: {
        email: invitedLower,
        tenantId: tenant.id,
        tokenHash: hash,
        role: 'WRITER',
        expires: new Date(Date.now() + 7 * 86_400_000),
        acceptedAt: null,
      },
    });
    // NG-587: both refuse a user without Google's proof, and spend neither the link nor the code.
    const { markProviderVerified } = await import('../src/lib/provider-verified-email');
    const invitedUser = { email: `  ${invitedMixed}  ` };
    await expect(
      registerInvitedOAuthUser(lib.db.prisma, { user: invitedUser, token: raw, locale: 'tr' })
    ).rejects.toThrow(/did not verify/);
    expect(await userByEmail(invitedLower)).toBeNull();
    markProviderVerified(invitedUser);
    const invited = await registerInvitedOAuthUser(lib.db.prisma, {
      user: invitedUser,
      token: raw,
      locale: 'tr',
    });
    expect(invited.email).toBe(invitedLower);
    expect(await userByEmail(invitedLower)).not.toBeNull();

    const { code } = await makeCode();
    const codeLower = newEmail('direct-code');
    const codeMixed = codeLower.toUpperCase().replace(/@EXAMPLE\.COM$/, '@Example.COM');
    const codedUser = { email: `  ${codeMixed}  ` };
    await expect(
      registerOAuthUserWithInvite(lib.db.prisma, { user: codedUser, code, locale: 'tr', province: null, readiness: null })
    ).rejects.toThrow(/did not verify/);
    expect(await userByEmail(codeLower)).toBeNull();
    markProviderVerified(codedUser);
    const coded = await registerOAuthUserWithInvite(lib.db.prisma, {
      user: codedUser,
      code,
      locale: 'tr',
      province: null,
      readiness: null,
    });
    expect(coded.email).toBe(codeLower);
    expect(await userByEmail(codeLower)).not.toBeNull();
  });

  // NG-536 F2 — the adapter refuses the plain registration by itself, even if
  // signIn were ever loosened: no invitation, no code, flag on → throw, no row.
  test('adapter createUser with the flag on and nothing parked: refused, no user row', async () => {
    const { markProviderVerified } = await import('../src/lib/provider-verified-email');
    const email = newEmail('adapter-closed');
    const user = { id: 'unused', email, emailVerified: null };
    markProviderVerified(user); // verified, so the flag alone refuses it (NG-587)

    await expect(authConfig!.adapter!.createUser!(user)).rejects.toThrow(/invite-only/);
    expect(await userByEmail(email)).toBeNull();
  });

  // NG-536 F3 — with the flag off the adapter stores the address normalised (trim +
  // lowercase), the same form decideOAuthSignIn matches on.
  test('adapter createUser, flag off: the address is stored trimmed and lowercased', async () => {
    const appEnvNow = (await import('../src/lib/env')).env;
    appEnvNow.SIGNUP_INVITE_ONLY = 'false';
    try {
      const lower = newEmail('adapter-norm');
      const { markProviderVerified } = await import('../src/lib/provider-verified-email');
      const user = { id: 'unused', email: `  ${lower.toUpperCase()} `, emailVerified: null };
      markProviderVerified(user);
      const created = await authConfig!.adapter!.createUser!(user);

      expect(created.email).toBe(lower);
      expect(await userByEmail(lower)).not.toBeNull();
    } finally {
      appEnvNow.SIGNUP_INVITE_ONLY = 'true';
    }
  });
});
