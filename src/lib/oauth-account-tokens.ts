/**
 * NG-126 — the OAuth tokens a provider hands back at sign-in are not stored.
 *
 * Auth.js passes the provider's `refresh_token`, `access_token` and `id_token`
 * to the adapter's `linkAccount`, and the Prisma adapter wrote them into
 * "Account" as they came. Nothing in src/ reads them back: sessions are JWT,
 * the sign-in decision reads the provider's profile at callback time, and the
 * GDPR export deliberately leaves them out (src/actions/user/export-data.ts).
 * Stored, they were only a liability: a Google refresh token is a standing
 * credential for the person's Google account, readable by anyone who reads the
 * table (a backup, a SQL injection, an operator console).
 *
 * The Google calendar sync keeps its own tokens in "CalendarConnection"; that
 * table is a separate consent and is not touched here.
 */

/** The token columns of "Account" that are never written. */
export const DROPPED_OAUTH_TOKEN_FIELDS = ['refresh_token', 'access_token', 'id_token'] as const;

type TokenFields = { [K in (typeof DROPPED_OAUTH_TOKEN_FIELDS)[number]]?: string | null };

/** A copy of `account` without the provider's tokens; everything else is kept. */
export function withoutOAuthTokens<T extends TokenFields>(account: T): T {
  const copy = { ...account };
  for (const field of DROPPED_OAUTH_TOKEN_FIELDS) delete copy[field];
  return copy;
}
