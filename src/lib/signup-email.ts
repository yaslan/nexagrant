/**
 * NG-536 F3 — the one place an address is normalised for a sign-up decision.
 * The invitation match, the verified-address check, the existing-account lookup,
 * the credentials sign-in and every sign-up write (the adapter's `createUser`,
 * the invitation branch and the agency-code branch) call this, so they cannot
 * disagree about one person's address. Case and surrounding spaces only; nothing
 * else is changed.
 *
 * A leaf module with no imports, so `invitations/accept.ts` and
 * `oauth-registration.ts` can both use it without an import cycle.
 */
export function normalizeSignupEmail(email: string): string {
  return email.trim().toLowerCase();
}
