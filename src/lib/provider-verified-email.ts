import { normalizeSignupEmail } from './signup-email';

/**
 * NG-587 — the proof that the provider verified this address, carried from the `signIn` callback
 * to the adapter's `createUser`. Auth.js drops it on the way (`createUser({ ...user, emailVerified:
 * null })`), but it spreads the same user object the callback was given, so a symbol key survives.
 * A symbol, because no claim of the provider's profile can ever set one. The value is the address
 * itself: a user object whose address changed in between is not verified any more.
 */
const PROVIDER_VERIFIED = Symbol('nexagrant.providerVerifiedEmail');
type MaybeProviderVerified = { email?: string | null; [PROVIDER_VERIFIED]?: string };

/** Only for the signIn callback, and only after `providerVerifiedEmail` (./oauth-registration) said yes. */
export function markProviderVerified(user: { email?: string | null }): void {
  if (user.email) (user as MaybeProviderVerified)[PROVIDER_VERIFIED] = normalizeSignupEmail(user.email);
}

/** Did the signIn callback see this address verified? Anything else is "no" (fail closed). */
export function isProviderVerified(user: { email?: string | null }): boolean {
  return Boolean(user.email) && (user as MaybeProviderVerified)[PROVIDER_VERIFIED] === normalizeSignupEmail(user.email!);
}

/** Every write of a Google registration calls this first: no proof, no row. */
export function assertProviderVerified(user: { email?: string | null }): void {
  if (!isProviderVerified(user)) {
    throw new Error('registration refused: the provider did not verify the e-mail address (NG-587)');
  }
}
