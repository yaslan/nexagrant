import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { encode } from 'next-auth/jwt';
import type { OAuthSignInDeps } from '../src/lib/oauth-registration';

/**
 * NG-518 — one source for the session-signing key. `authConfig.secret` (Auth.js) and
 * `readSignedInUser` (the NG-515 "signed in as another account" check) must decode the same
 * cookies. Before this, one read process.env directly and the other read env.ts; during a key
 * rotation a cookie Auth.js accepted could be unreadable to the check, which then fell open.
 *
 * The rotation window is AUTH_SECRET (current, signs) + AUTH_SECRET_PREVIOUS (still decodes).
 */

const CURRENT = 'ng518-current-signing-key-0123456789abcdef';
const PREVIOUS = 'ng518-previous-signing-key-fedcba9876543210';
const COOKIE_NAME = 'authjs.session-token';
const USER_ID = 'user-ng518-1';

const state = vi.hoisted(() => ({
  cookieValue: undefined as string | undefined,
  users: new Map<string, { id: string; email: string | null }>(),
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'authjs.session-token' && state.cookieValue !== undefined ? { value: state.cookieValue } : undefined,
  }),
}));

vi.mock('../src/lib/db', () => ({
  prisma: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => state.users.get(where.id) ?? null,
    },
  },
}));

const ENV_KEYS = ['AUTH_SECRET', 'NEXTAUTH_SECRET', 'AUTH_SECRET_PREVIOUS'] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

function setSecrets(values: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  for (const key of ENV_KEYS) {
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** A session cookie as Auth.js writes it, signed with `secret` for user `sub`. */
async function sessionCookie(secret: string, sub: string): Promise<string> {
  return encode({ token: { sub }, secret, salt: COOKIE_NAME });
}

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  state.cookieValue = undefined;
  state.users = new Map([[USER_ID, { id: USER_ID, email: 'owner@example.test' }]]);
  vi.resetModules();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('NG-518 session secret: one source for Auth.js and readSignedInUser', () => {
  test('rotation: a cookie signed with the previous key is still read (NG-515 check does not fall open)', async () => {
    setSecrets({ AUTH_SECRET: CURRENT, AUTH_SECRET_PREVIOUS: PREVIOUS });
    state.cookieValue = await sessionCookie(PREVIOUS, USER_ID);
    const { readSignedInUser } = await import('../src/lib/auth');
    await expect(readSignedInUser()).resolves.toEqual({ id: USER_ID, email: 'owner@example.test' });
  });

  test('rotation without the previous key: a cookie signed with a retired key is not read', async () => {
    setSecrets({ AUTH_SECRET: CURRENT });
    state.cookieValue = await sessionCookie(PREVIOUS, USER_ID);
    const { readSignedInUser } = await import('../src/lib/auth');
    await expect(readSignedInUser()).resolves.toBeNull();
  });

  test('the current key still reads a cookie it signed (today: single key)', async () => {
    setSecrets({ AUTH_SECRET: CURRENT });
    state.cookieValue = await sessionCookie(CURRENT, USER_ID);
    const { readSignedInUser } = await import('../src/lib/auth');
    await expect(readSignedInUser()).resolves.toEqual({ id: USER_ID, email: 'owner@example.test' });
  });

  test('equality: authConfig.secret is the key readSignedInUser decodes with', async () => {
    setSecrets({ AUTH_SECRET: CURRENT, AUTH_SECRET_PREVIOUS: PREVIOUS });
    const { authConfig } = await import('../src/lib/auth');
    const { authSessionSecret } = await import('../src/lib/env');
    expect(authConfig.secret).toEqual([CURRENT, PREVIOUS]);
    expect(authConfig.secret).toEqual(authSessionSecret());
  });

  test('equality without the previous key: a single string, same as before', async () => {
    setSecrets({ AUTH_SECRET: CURRENT });
    const { authConfig } = await import('../src/lib/auth');
    const { authSessionSecret } = await import('../src/lib/env');
    expect(authConfig.secret).toBe(CURRENT);
    expect(authConfig.secret).toEqual(authSessionSecret());
  });

  test('NEXTAUTH_SECRET (legacy name) still works when AUTH_SECRET is blank', async () => {
    setSecrets({ AUTH_SECRET: '   ', NEXTAUTH_SECRET: CURRENT });
    const { authConfig } = await import('../src/lib/auth');
    expect(authConfig.secret).toBe(CURRENT);
  });

  test('no key configured: no key is passed, so Auth.js still reports MissingSecret', async () => {
    setSecrets({});
    const { authConfig } = await import('../src/lib/auth');
    const { authSessionSecret } = await import('../src/lib/env');
    expect(authSessionSecret()).toBeNull();
    // NextAuth(authConfig) fills an empty secret with [] (@auth/core lib/utils/env.js) and then
    // reports MissingSecret on the first request; no non-empty key may appear here.
    const secret: unknown = authConfig.secret;
    expect(secret === undefined || (Array.isArray(secret) && secret.length === 0)).toBe(true);
  });

  // NG-518 Ö-2 — the decision, not only the reader. The NG-517 refusal (`signed_in_as_other`)
  // runs on the real readSignedInUser, fed by a cookie signed with the PREVIOUS key.
  describe('decision: decideOAuthSignIn with a rotation-window cookie', () => {
    const OTHER_OWNER = 'user-ng518-owner-of-the-linked-account';

    function depsFor(accountOwnerId: string, readSignedInUser: () => Promise<{ id: string; email: string | null } | null>) {
      return {
        readSignedInUser,
        accountExists: async () => true,
        accountOwnerId: async () => accountOwnerId,
        readInvite: async () => ({ status: 'none' }),
        clearInvite: async () => {},
      } as unknown as OAuthSignInDeps;
    }

    const googleInput = { provider: 'google', providerAccountId: 'g-123', email: 'owner@example.test', profile: undefined };

    test('signed in (cookie signed with PREVIOUS) → an account linked to another user is refused with signed_in_as_other', async () => {
      setSecrets({ AUTH_SECRET: CURRENT, AUTH_SECRET_PREVIOUS: PREVIOUS });
      state.cookieValue = await sessionCookie(PREVIOUS, USER_ID);
      const { readSignedInUser } = await import('../src/lib/auth');
      const { decideOAuthSignIn } = await import('../src/lib/oauth-registration');
      await expect(decideOAuthSignIn(googleInput, depsFor(OTHER_OWNER, readSignedInUser))).resolves.toEqual({
        allow: false,
        redirect: '/tr/giris?error=signed_in_as_other',
      });
    });

    test('signed in (cookie signed with PREVIOUS) → an account linked to that same user is allowed', async () => {
      setSecrets({ AUTH_SECRET: CURRENT, AUTH_SECRET_PREVIOUS: PREVIOUS });
      state.cookieValue = await sessionCookie(PREVIOUS, USER_ID);
      const { readSignedInUser } = await import('../src/lib/auth');
      const { decideOAuthSignIn } = await import('../src/lib/oauth-registration');
      await expect(decideOAuthSignIn(googleInput, depsFor(USER_ID, readSignedInUser))).resolves.toEqual({ allow: true });
    });
  });
});
