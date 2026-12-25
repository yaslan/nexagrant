/**
 * Google registration — the rules ADR-0006 puts on the only sign-in
 * production has (TASK-MUM676F010E9G).
 *
 * Two halves, both called from src/lib/auth.ts:
 *
 *   1. `decideOAuthSignIn` — the `signIn` callback. It runs after the provider
 *      has answered and BEFORE the adapter writes anything, so it is the one
 *      place an OAuth registration can be refused without deleting a user:
 *      no acknowledgement, a bad or expired invite, or an e-mail link the
 *      provider has not vouched for.
 *   2. `registerOAuthUserWithInvite` — the adapter's `createUser` when an
 *      invite code came along. User, code use, tenant, workspace, membership,
 *      consent rows and audit event are ONE transaction, as on the e-mail path:
 *      a code whose agency link could fail after the account exists would open
 *      exactly the unlinked account S2-a was avoiding.
 *
 * Kept free of NextAuth so the decision can be tested with a fake provider and
 * the transaction on the `fabrika_app` role.
 */
import type { Prisma, PrismaClient, User } from '@prisma/client';

import { InviteCodeRejectedError, redeemInviteCode } from './agency/codes';
import type { RegistrationInviteRead } from './agency/registration-invite-cookie';
import type { InvitationSignInView } from './invitations/accept';
import { acknowledgementMatchesCurrent } from './legal/consent-documents';
import { bindTransactionToTenant, writeRegistrationConsent } from './legal/registration-consent';
import { readinessSettings } from './readiness/account';
import { createIdentityUserIn } from './system-scope';
import { withNewTenantGateRules } from './gates/g1-rules';
import { startNgTrialAtRegistration } from './billing/nexagrant/repository';
import { normalizeSignupEmail } from './signup-email';

/** NG-536 F3 — the one sign-up normaliser lives in `./signup-email`; re-exported for existing importers. */
export { normalizeSignupEmail };

/** Query values the registration screen turns into one message each. */
export const OAUTH_SIGNIN_ERROR = {
  /** Every unusable code, and an unreadable or expired invite cookie: one message. */
  inviteInvalid: 'invite_invalid',
  disclosureRequired: 'disclosure_required',
  emailUnverified: 'email_unverified',
  /** NG-587 — a NEW account with an address Google did not verify. Apart from the above: no account exists yet. */
  signupEmailUnverified: 'signup_email_unverified',
  /** TASK-MUN2793A57Z9I — a registration from an invitation link, with a different Google address. */
  emailMismatch: 'email_mismatch',
  /** TASK-MUN2793A57Z9I — the inviting tenant's free pilot has ended; joining it is a write. */
  pilotExpired: 'pilot_expired',
  /**
   * NG-515 — someone is signed in on this browser and the provider account has
   * another address: it would be linked to the signed-in user. Sign out first.
   */
  signedInAsOther: 'signed_in_as_other',
  /** NG-531 — new accounts are by invitation only for now. */
  signupClosed: 'signup_closed',
} as const;

export type OAuthSignInError = (typeof OAUTH_SIGNIN_ERROR)[keyof typeof OAUTH_SIGNIN_ERROR];

/**
 * Has the provider itself vouched that this person controls `email`?
 *
 * This is what `allowDangerousEmailAccountLinking` is allowed to rest on
 * (ADR-0006). Auth.js links a new Google login to an existing User
 * purely because the addresses match; if the provider hands out addresses it
 * never verified, whoever claims the address takes over the account.
 *
 * - Google: the ID token's `email_verified`. Google sets it for Gmail and for
 *   Workspace addresses it has verified.
 * - Microsoft Entra ID was removed (ADR-0006, owner decision 29.09); its
 *   plain `email` claim is unverified and admin-editable, so bringing it back
 *   needs `xms_edov` / `verified_primary_email` checked here first.
 *
 * Anything else — an unknown provider, a missing or non-true claim — is "not
 * verified". Failing closed costs a person one extra step; failing open costs
 * them the account.
 */
export function providerVerifiedEmail(
  provider: string,
  profile: Record<string, unknown> | undefined,
  email: string | null | undefined
): boolean {
  if (!profile || !email) return false;
  const address = normalizeSignupEmail(email);
  if (provider === 'google') {
    const claimed = typeof profile.email === 'string' ? normalizeSignupEmail(profile.email) : null;
    return profile.email_verified === true && claimed === address;
  }
  return false;
}

/**
 * NG-587 — the proof that the provider verified this address, carried from the `signIn` callback
 * to the adapter's `createUser`. Auth.js drops it on the way (`createUser({ ...user, emailVerified:
 * null })`), but it spreads the same user object the callback was given, so a symbol key survives.
 * A symbol, because no claim of the provider's profile can ever set one. The value is the address
 * itself: a user object whose address changed in between is not verified any more.
 */
const PROVIDER_VERIFIED = Symbol('nexagrant.providerVerifiedEmail');
type MaybeProviderVerified = { email?: string | null; [PROVIDER_VERIFIED]?: string };

/** Only for the signIn callback, and only after {@link providerVerifiedEmail} said yes. */
export function markProviderVerified(user: { email?: string | null }): void {
  if (user.email) (user as MaybeProviderVerified)[PROVIDER_VERIFIED] = normalizeSignupEmail(user.email);
}

/** Did the signIn callback see this address verified? Anything else is "no" (fail closed). */
export function isProviderVerified(user: { email?: string | null }): boolean {
  return Boolean(user.email) && (user as MaybeProviderVerified)[PROVIDER_VERIFIED] === normalizeSignupEmail(user.email!);
}

export interface OAuthSignInInput {
  provider: string;
  providerAccountId: string;
  /** The address the provider's profile maps to — what Auth.js looks users up by. */
  email: string | null | undefined;
  /** The raw ID-token / userinfo claims. */
  profile: Record<string, unknown> | undefined;
}

export interface OAuthSignInDeps {
  accountExists(provider: string, providerAccountId: string): Promise<boolean>;
  /**
   * NG-517 — the user id that owns this provider account, or null when there is
   * none. Compared by id, never by address: a signed-in browser may only
   * sign in through an account its own user owns. Optional so a caller without
   * a session check behaves as before; with a session and no answer, the sign-in
   * is refused (fail closed).
   */
  accountOwnerId?(provider: string, providerAccountId: string): Promise<string | null>;
  userExistsByEmail(email: string): Promise<boolean>;
  readInvite(): Promise<RegistrationInviteRead>;
  /** The plain (no-code) acknowledgement cookie is present and current. */
  readAcknowledged(): Promise<boolean>;
  /** Would this code be accepted right now? Must not use it up. */
  probeInviteCode(code: string): Promise<boolean>;
  noteRejection(code: string): Promise<void>;
  clearInvite(): Promise<void>;
  /**
   * TASK-MUN2793A57Z9I — the tenant invitation parked by the accept screen
   * (src/lib/invitations/accept.ts `readInvitationForSignIn`). Optional so a
   * caller without one behaves as before.
   */
  readInvitation?(): Promise<InvitationSignInView>;
  /**
   * NG-515 — the user this browser's session cookie names, read the way
   * Auth.js reads it before linking (`handleLoginOrRegister`: a new OAuth
   * account is linked to the session's user). Null when nobody is signed in or
   * the cookie does not decode. Optional so a caller without one behaves as before.
   */
  readSignedInUser?(): Promise<{ id: string; email: string | null } | null>;
  /** NG-531 — true: a new account needs a tenant invitation. Optional: absent means open. */
  signupInviteOnly?(): boolean;
}

/**
 * `plainRegistration` — let through as a registration without a code, the one
 * outcome that still needs the plain acknowledgement cookie (events.createUser
 * reads it into the consent rows). Every other outcome must spend that cookie
 * at once (İNCELEME-13 B-1).
 */
export type OAuthSignInDecision =
  | { allow: true; plainRegistration?: true }
  | { allow: false; redirect: string };

/**
 * Where a refused OAuth sign-in lands. Also used by the `pages.error` route
 * (src/app/api/auth/hata/route.ts) for a code that died after the probe.
 */
export function oauthRefusalPath(locale: string, page: 'kayit' | 'giris', error: OAuthSignInError): string {
  const safeLocale = locale === 'en' ? 'en' : 'tr';
  return `/${safeLocale}/${page}?error=${error}`;
}

function refuse(locale: string, page: 'kayit' | 'giris', error: OAuthSignInError): OAuthSignInDecision {
  return { allow: false, redirect: oauthRefusalPath(locale, page, error) };
}

/**
 * Where a refused registration from an invitation link lands: back on the
 * accept screen, which reads the invitation from its cookie again. No error
 * for an invitation that is no longer usable — the screen says which state it
 * is in (expired, used, …) by itself.
 */
export function invitationRefusalPath(locale: string, error?: OAuthSignInError): string {
  const safeLocale = locale === 'en' ? 'en' : 'tr';
  return `/${safeLocale}/accept-invite/continue${error ? `?error=${error}` : ''}`;
}

/**
 * The `signIn` callback for an OAuth provider. See the module comment.
 *
 * - A returning login (this provider account is already linked) is let through
 *   untouched. An invite code is ignored: linking an existing tenant to an
 *   agency is not B1 (HUKUK-10), and a stale cookie must not do it silently.
 * - An address that already has an account links only if the provider verified
 *   it. The code is ignored here too.
 * - Anything else is a registration: it needs an address the provider verified
 *   (NG-587), the acknowledgement, and with a code, the addendum-bearing
 *   acknowledgement and a code that would redeem.
 */
export async function decideOAuthSignIn(
  input: OAuthSignInInput,
  deps: OAuthSignInDeps
): Promise<OAuthSignInDecision> {
  const invite = await deps.readInvite();
  const locale = invite.status === 'ok' ? invite.invite.locale : 'tr';

  // NG-515 / NG-517 — read once; both branches below need it.
  const signedIn = deps.readSignedInUser ? await deps.readSignedInUser() : null;

  if (await deps.accountExists(input.provider, input.providerAccountId)) {
    // NG-517 — a provider account that is already linked is a returning login
    // for its owner. With a session on this browser it is one only when the
    // session user owns it; another user's account gets signed_in_as_other,
    // not Auth.js's OAuthAccountNotLinked ("another sign-in method"), which
    // is the wrong explanation. Compared by user id, so an address does not
    // decide it. No session: unchanged, the returning login goes through.
    if (signedIn) {
      const ownerId = deps.accountOwnerId
        ? await deps.accountOwnerId(input.provider, input.providerAccountId)
        : null;
      if (ownerId !== signedIn.id) {
        await deps.clearInvite();
        return refuse(locale, 'giris', OAUTH_SIGNIN_ERROR.signedInAsOther);
      }
    }
    await deps.clearInvite();
    return { allow: true };
  }

  const email = input.email ? normalizeSignupEmail(input.email) || null : null;

  // NG-515 — with a session on this browser Auth.js does not look the address
  // up at all: it links the new provider account to the signed-in user. On
  // 08.12 that put a second person's Google account on someone else's user,
  // and that Google account opened the other person's workspace from then on.
  // Only the signed-in user's own address may be added this way, and it then
  // goes through the ADR-0006 check below like any e-mail link. Missing
  // addresses on either side fail closed. (A provider account that is already
  // linked is decided above, by its owner.)
  if (signedIn) {
    const signedInEmail = signedIn.email ? normalizeSignupEmail(signedIn.email) || null : null;
    if (!email || !signedInEmail || email !== signedInEmail) {
      await deps.clearInvite();
      return refuse(locale, 'giris', OAUTH_SIGNIN_ERROR.signedInAsOther);
    }
  }

  if (email && (await deps.userExistsByEmail(email))) {
    if (!providerVerifiedEmail(input.provider, input.profile, email)) {
      await deps.clearInvite();
      return refuse(locale, 'giris', OAUTH_SIGNIN_ERROR.emailUnverified);
    }
    await deps.clearInvite();
    return { allow: true };
  }

  // A registration.

  // TASK-MUN2793A57Z9I — started from a tenant invitation's accept screen. It
  // joins the inviting tenant (the adapter's createUser) and never falls
  // through to a plain registration, which would open a tenant of its own:
  // every way out of this branch is either that join or a refusal back to the
  // accept screen, before any row exists. An agency code cannot ride along.
  const invitation: InvitationSignInView = deps.readInvitation ? await deps.readInvitation() : { status: 'none' };
  if (invitation.status !== 'none') {
    await deps.clearInvite();
    const back = (error?: OAuthSignInError): OAuthSignInDecision => ({
      allow: false,
      redirect: invitationRefusalPath(invitation.locale, error),
    });
    if (invitation.status === 'unusable') return back();
    // The address decides which invitation this account may accept, so it has
    // to be one Google vouches for (se-fb (c)).
    if (!providerVerifiedEmail(input.provider, input.profile, email)) return back(OAUTH_SIGNIN_ERROR.emailUnverified);
    if (email !== normalizeSignupEmail(invitation.email)) return back(OAUTH_SIGNIN_ERROR.emailMismatch);
    if (invitation.readOnly) return back(OAUTH_SIGNIN_ERROR.pilotExpired);
    if (!(await deps.readAcknowledged())) return back(OAUTH_SIGNIN_ERROR.disclosureRequired);
    return { allow: true };
  }

  // NG-531 — past this point nobody holds a tenant invitation. An agency code
  // brings a new customer, so it is refused too and not consumed (owner decision
  // 10.12: "ajans kodu da kapalı").
  if (deps.signupInviteOnly?.()) {
    await deps.clearInvite();
    return refuse(locale, 'kayit', OAUTH_SIGNIN_ERROR.signupClosed);
  }

  // NG-587 (owner decision 19.12) — no user row before the address is verified. Without this,
  // whoever first shows up with somebody else's address owns the account, and the real owner is
  // later linked to that same user by the verified-address rule above. Before the code is probed:
  // a refused registration neither uses nor counts it.
  if (!providerVerifiedEmail(input.provider, input.profile, email)) {
    await deps.clearInvite();
    return refuse(locale, 'kayit', OAUTH_SIGNIN_ERROR.signupEmailUnverified);
  }

  if (invite.status === 'invalid') {
    await deps.clearInvite();
    return refuse(locale, 'kayit', OAUTH_SIGNIN_ERROR.inviteInvalid);
  }
  if (invite.status === 'ok') {
    // The server action checked this before setting the cookie; checked again
    // because the addendum may have been republished during the round trip.
    if (!acknowledgementMatchesCurrent(invite.invite.acknowledgement, { agency: true })) {
      await deps.clearInvite();
      return refuse(locale, 'kayit', OAUTH_SIGNIN_ERROR.disclosureRequired);
    }
    if (!(await deps.probeInviteCode(invite.invite.code))) {
      await deps.noteRejection(invite.invite.code).catch(() => {});
      await deps.clearInvite();
      return refuse(locale, 'kayit', OAUTH_SIGNIN_ERROR.inviteInvalid);
    }
    return { allow: true };
  }
  if (!(await deps.readAcknowledged())) {
    return refuse(locale, 'kayit', OAUTH_SIGNIN_ERROR.disclosureRequired);
  }
  return { allow: true, plainRegistration: true };
}

/** Thrown by the probe's transaction to roll back the use it just made. */
class ProbeRollback extends Error {
  constructor(readonly accepted: boolean) {
    super('invite probe rollback');
  }
}

/**
 * Would `code` redeem right now? Answers by redeeming it inside a transaction
 * that is always rolled back, so the verdict is `redeem_agency_invite`'s own
 * (no second copy of its rules to drift) and nothing is counted. The real use
 * happens in `registerOAuthUserWithInvite`, which re-checks under its own lock.
 */
export async function probeInviteCode(client: PrismaClient, code: string): Promise<boolean> {
  try {
    await client.$transaction(async (tx) => {
      throw new ProbeRollback((await redeemInviteCode(tx, code)) !== null);
    });
  } catch (e) {
    if (e instanceof ProbeRollback) return e.accepted;
    throw e;
  }
  return false;
}

export interface OAuthTenantBootstrap {
  userId: string;
  userName: string | null | undefined;
  province: string | null;
  readiness: string | null;
  /** The agency the redeemed code belongs to, or null without a code. */
  agencyId: string | null;
  /** Write the consent rows: only when the acknowledgement really travelled. */
  acknowledged: boolean;
  /**
   * The language the notice was read in, when the round trip carried it (the
   * signed invite cookie does). Defaults to `tr` — see below.
   */
  locale?: 'tr' | 'en';
}

/**
 * Tenant, workspace, owner membership and — only with an acknowledgement —
 * the consent rows, inside the caller's transaction. With an agency the rows
 * include the addendum, and the redemption is audited in the new tenant.
 */
export async function bootstrapOAuthTenant(
  tx: Prisma.TransactionClient,
  input: OAuthTenantBootstrap
): Promise<string> {
  const tenant = await tx.tenant.create({
    data: {
      name: `${input.userName || 'My'} Organization`,
      slug: `org-${input.userId.slice(-6)}`,
      country: 'TR',
      orgType: 'SME',
      province: input.province,
      // NG-390 (K-589949 = A): a new tenant starts with the NDA and budget-share G1 rules on.
      settings: withNewTenantGateRules(readinessSettings(input.readiness)),
      // No plan: a tenant without a subscription is on Discover, which is what a code grants.
      agencyId: input.agencyId,
    },
  });

  // Tenant-scoped writes need the tenant bound, or RLS refuses them off a
  // superuser connection (see bindTransactionToTenant).
  await bindTransactionToTenant(tx, tenant.id);
  // NG-57: the NexaGrant trial (14 days; a municipality 30) starts with the account.
  await startNgTrialAtRegistration(tx, { tenantId: tenant.id, orgType: tenant.orgType });

  const workspace = await tx.workspace.create({
    data: { tenantId: tenant.id, name: 'Default Workspace', slug: 'default' },
  });

  await tx.membership.create({
    data: {
      userId: input.userId,
      tenantId: tenant.id,
      role: 'TENANT_OWNER',
      workspaceIds: [workspace.id],
    },
  });

  if (input.acknowledged) {
    await writeRegistrationConsent(tx, {
      tenantId: tenant.id,
      userId: input.userId,
      // An invite registration carries the locale in its signed cookie
      // (İNCELEME-13 Ö-1). The plain round trip does not; `tr` is the app's
      // default and what the registration page serves without a prefix.
      // Guessing from an e-mail domain would be a guess recorded as a fact.
      locale: input.locale ?? 'tr',
      agency: input.agencyId !== null,
    });
  }

  if (input.agencyId) {
    await tx.auditEvent.create({
      data: {
        tenantId: tenant.id,
        actorId: input.userId,
        type: 'agency.invite.redeemed',
        data: { agencyId: input.agencyId },
      },
    });
  }

  return tenant.id;
}

export interface OAuthInviteRegistration {
  user: {
    email: string;
    name?: string | null;
    image?: string | null;
  };
  code: string;
  /** The locale from the signed invite cookie — the language the addendum was read in. */
  locale: 'tr' | 'en';
  province: string | null;
  readiness: string | null;
}

/**
 * The adapter's `createUser` for a registration that carries a code. One
 * transaction: if the code does not redeem, nothing is written and
 * `InviteCodeRejectedError` is thrown (the caller counts the refusal outside
 * the rolled-back transaction). No fallback user on a database error either —
 * the plain adapter's fake-user fallback would open an account with no agency
 * link and no record.
 */
export async function registerOAuthUserWithInvite(
  client: PrismaClient,
  input: OAuthInviteRegistration
): Promise<User> {
  return client.$transaction(async (tx) => {
    // NG-529 (ADR-0013 C): "User" is written by identity_create_user, inside THIS
    // transaction, so the user stays atomic with the redemption and bootstrap that follow.
    // NG-536 F3: the same address normalisation as every other sign-up write (dev).
    const user = await createIdentityUserIn(tx, {
      email: normalizeSignupEmail(input.user.email),
      name: input.user.name ?? null,
      image: input.user.image ?? null,
      // The adapter let this through only with Google's proof (auth.ts createUser, NG-587).
      evidence: 'google-verified',
    });
    const agencyId = await redeemInviteCode(tx, input.code);
    if (!agencyId) throw new InviteCodeRejectedError();
    await bootstrapOAuthTenant(tx, {
      userId: user.id,
      userName: user.name,
      province: input.province,
      readiness: input.readiness,
      agencyId,
      locale: input.locale,
      // The signIn callback let this registration through only with the
      // addendum-bearing acknowledgement, so the rows are always written here.
      acknowledged: true,
    });
    return user;
  });
}
