import { describe, expect, test, vi } from 'vitest';

import { signupInviteOnly } from '../src/lib/env';
import type { InvitationSignInView } from '../src/lib/invitations/accept';
import { type OAuthSignInDeps, decideOAuthSignIn } from '../src/lib/oauth-registration';

/**
 * NG-531 — while the KVKK art.9 standard contracts are unsigned (owner decision 10.12),
 * nobody new signs up without a tenant invitation. Returning users are untouched.
 */
const input = {
  provider: 'google',
  providerAccountId: 'sub-1',
  email: 'new@example.com',
  profile: { email: 'new@example.com', email_verified: true },
};

function deps(over: Partial<OAuthSignInDeps> = {}): OAuthSignInDeps {
  return {
    accountExists: async () => false,
    userExistsByEmail: async () => false,
    readInvite: async () => ({ status: 'none' }),
    readAcknowledged: async () => true,
    probeInviteCode: async () => true,
    noteRejection: async () => {},
    clearInvite: vi.fn(async () => {}),
    signupInviteOnly: () => true,
    ...over,
  };
}

const closed = { allow: false, redirect: '/tr/kayit?error=signup_closed' };

describe('invite-only sign-up', () => {
  test('refuses a new account without an invitation', async () => {
    expect(await decideOAuthSignIn(input, deps())).toEqual(closed);
  });

  test('refuses a new account that carries only an agency code', async () => {
    const readInvite = async () => ({
      status: 'ok' as const,
      invite: { code: 'ABCD-EFGH-JKMN', acknowledgement: 'x', locale: 'tr' as const },
    });
    expect(await decideOAuthSignIn(input, deps({ readInvite }))).toEqual(closed);
  });

  test('lets a linked account and a known address back in', async () => {
    expect(await decideOAuthSignIn(input, deps({ accountExists: async () => true }))).toEqual({ allow: true });
    expect(await decideOAuthSignIn(input, deps({ userExistsByEmail: async () => true }))).toEqual({ allow: true });
  });

  test('lets a tenant invitation through', async () => {
    const invitation: InvitationSignInView = {
      status: 'pending',
      email: 'new@example.com',
      locale: 'tr',
      readOnly: false,
    };
    expect(await decideOAuthSignIn(input, deps({ readInvitation: async () => invitation }))).toEqual({ allow: true });
  });

  test('is off unless the variable is the literal true', async () => {
    expect(signupInviteOnly({})).toBe(false);
    expect(signupInviteOnly({ SIGNUP_INVITE_ONLY: 'false' })).toBe(false);
    expect(signupInviteOnly({ SIGNUP_INVITE_ONLY: 'true' })).toBe(true);
    expect(await decideOAuthSignIn(input, deps({ signupInviteOnly: () => false }))).toEqual({
      allow: true,
      plainRegistration: true,
    });
  });
});
