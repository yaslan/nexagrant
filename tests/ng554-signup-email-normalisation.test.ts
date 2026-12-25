import { beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * NG-554 N2 / N5 — the credentials sign-in and sign-up paths and the adapter's
 * database-error fallback use the one sign-up normaliser (`normalizeSignupEmail`,
 * src/lib/signup-email.ts). The database, cookies and next-auth are replaced; the
 * real `authConfig` (authorize + adapter) runs.
 */

const m = vi.hoisted(() => ({
  findUnique: vi.fn(),
  transaction: vi.fn(),
  createIdentityUserIn: vi.fn(),
  withSystemScope: vi.fn(),
  signupInviteOnly: vi.fn(() => false),
  acknowledgementMatchesCurrent: vi.fn(() => true),
}));

vi.mock('next-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next-auth')>()),
  default: () => ({ handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn(), unstable_update: vi.fn() }),
}));
vi.mock('next-auth/providers/google', () => ({ default: (cfg: object) => ({ id: 'google', ...cfg }) }));
vi.mock('next-auth/providers/credentials', () => ({ default: (cfg: object) => ({ id: 'credentials', ...cfg }) }));
vi.mock('@auth/prisma-adapter', () => ({ PrismaAdapter: () => ({}) }));
vi.mock('next-auth/jwt', () => ({ decode: vi.fn(async () => null) }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => {}, delete: () => {} }),
  headers: async () => new Headers(),
}));
vi.mock('@/lib/db', () => ({
  prisma: { user: { findUnique: m.findUnique }, $transaction: m.transaction },
  withTenant: vi.fn(),
}));
vi.mock('@/lib/system-scope', () => ({
  createIdentityUserIn: m.createIdentityUserIn,
  withSystemScope: m.withSystemScope,
}));
vi.mock('@/lib/env', () => ({
  authSessionSecret: () => 'test-secret',
  env: {},
  signupInviteOnly: m.signupInviteOnly,
}));
vi.mock('@/lib/legal/consent-documents', () => ({ acknowledgementMatchesCurrent: m.acknowledgementMatchesCurrent }));
// The Credentials provider is registered only with demo sign-in on (auth.ts `demoLoginEnabled`).
vi.mock('@/lib/demo-login', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/demo-login')>()),
  isDemoLoginEnabled: () => true,
}));

import { authConfig } from '@/lib/auth';
import { markProviderVerified } from '@/lib/provider-verified-email';

type CredentialsAuthorize = (credentials: Record<string, unknown>) => Promise<unknown>;

function credentialsAuthorize(): CredentialsAuthorize {
  const provider = (authConfig.providers as Array<{ id?: string; authorize?: CredentialsAuthorize }>).find(
    (p) => p.id === 'credentials'
  );
  if (!provider?.authorize) throw new Error('credentials provider has no authorize');
  return provider.authorize;
}

const MIXED = '  Alice.Test@Example.COM ';
const NORMAL = 'alice.test@example.com';

beforeEach(() => {
  m.findUnique.mockReset();
  m.transaction.mockReset();
  m.createIdentityUserIn.mockReset();
  m.withSystemScope.mockReset();
  m.signupInviteOnly.mockReset().mockReturnValue(false);
  m.acknowledgementMatchesCurrent.mockReset().mockReturnValue(true);
});

describe('NG-554 N2 — credentials sign-in and sign-up with a spaced, mixed-case address', () => {
  test('sign-in looks the account up under the normalised address', async () => {
    const existing = { id: 'user-1', email: NORMAL };
    m.findUnique.mockResolvedValue(existing);

    await credentialsAuthorize()({ email: MIXED }).catch(() => undefined);

    expect(m.findUnique).toHaveBeenCalledWith({ where: { email: NORMAL } });
  });

  test('sign-up creates the account under the normalised address', async () => {
    m.findUnique.mockResolvedValue(null);
    m.createIdentityUserIn.mockResolvedValue({ id: 'user-2' });
    // Stop the registration right after the user row: the tenant write is not under test.
    m.transaction.mockImplementation(async (cb: (tx: object) => Promise<unknown>) => cb({}));

    await credentialsAuthorize()({ email: MIXED, acknowledgement: 'ack' }).catch(() => undefined);

    expect(m.createIdentityUserIn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ email: NORMAL }));
  });
});

describe('NG-554 N5 / NG-587 — adapter database-error fallback', () => {
  // NG-587: no address means no verified address, so the registration is refused before the
  // write. It used to come back as a fake user.
  test('a user with no email is refused, not turned into a fake user', async () => {
    m.withSystemScope.mockRejectedValue(new Error('db down'));
    const adapter = authConfig.adapter as unknown as {
      createUser: (u: { id: string; email?: string; emailVerified: null; name?: string }) => Promise<{ email?: string }>;
    };

    await expect(adapter.createUser({ id: 'x', emailVerified: null, name: 'No Mail' })).rejects.toThrow(/did not verify/);
    expect(m.withSystemScope).not.toHaveBeenCalled();
  });

  test('a verified user still gets the fallback, under the normalised address', async () => {
    m.withSystemScope.mockRejectedValue(new Error('db down'));
    const adapter = authConfig.adapter as unknown as {
      createUser: (u: { id: string; email?: string; emailVerified: null }) => Promise<{ email?: string }>;
    };
    const user = { id: 'x', email: MIXED, emailVerified: null };
    markProviderVerified(user);

    // Auth.js hands createUser a spread copy, not the object itself.
    expect((await adapter.createUser({ ...user, emailVerified: null })).email).toBe(NORMAL);
  });
});
