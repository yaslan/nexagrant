import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * NG-514 / TASK-MXEUPVUYJTJVK — Google sign-in must always show the account
 * chooser. Without `prompt=select_account`, Google reuses the browser's open
 * Google session, so after a sign-out a different person silently gets the
 * previous account.
 *
 * The Google provider factory is mocked to record the options auth.ts passes
 * to it; the NextAuth factory is mocked to capture the whole config.
 */

const { captured, googleCalls } = vi.hoisted(() => ({
  captured: { config: undefined as unknown },
  googleCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('next-auth', () => ({
  CredentialsSignin: class CredentialsSignin extends Error {},
  default: (config: unknown) => {
    captured.config = config;
    return { handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() };
  },
}));
vi.mock('next-auth/providers/google', () => ({
  default: (options: Record<string, unknown>) => {
    googleCalls.push(options);
    return { id: 'google' };
  },
}));
vi.mock('next-auth/providers/credentials', () => ({
  default: (c: { authorize: (x: Record<string, unknown>) => Promise<unknown> }) => ({ id: 'credentials', authorize: c.authorize }),
}));
vi.mock('@auth/prisma-adapter', () => ({ PrismaAdapter: () => ({}) }));
vi.mock('./db', () => ({ prisma: { user: { findUnique: vi.fn(), update: vi.fn() }, $transaction: vi.fn() } }));
vi.mock('./system-scope', () => ({
  withSystemScope: async (_purpose: string, _context: string, cb: (tx: unknown) => Promise<unknown>) => cb({}),
}));

async function loadAuth(): Promise<void> {
  vi.resetModules();
  googleCalls.length = 0;
  captured.config = undefined;
  await import('./auth');
}

describe('Google provider account chooser (NG-514)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('passes prompt=select_account in the Google authorization params', async () => {
    await loadAuth();

    expect(googleCalls).toHaveLength(1);
    const options = googleCalls[0] as {
      authorization?: { params?: Record<string, unknown> };
    };
    expect(options.authorization?.params?.prompt).toBe('select_account');
  });

  it('keeps the existing Google provider options next to the prompt', async () => {
    await loadAuth();

    const options = googleCalls[0] as Record<string, unknown>;
    expect(options.allowDangerousEmailAccountLinking).toBe(true);
    expect('clientId' in options).toBe(true);
    expect('clientSecret' in options).toBe(true);
  });
});
