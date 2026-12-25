import type { Prisma, PrismaClient, User } from '@prisma/client';
import { systemDbClient } from '@/lib/db';
import { logger } from '@/lib/logger';
import { dbTxMaxWaitMs } from '@/lib/env';

/**
 * The one sanctioned way out of a tenant scope (TASK-MTVTPVTEBCF5Z, slice 6).
 *
 * ---------------------------------------------------------------------------
 * The problem this exists to solve, measured
 * ---------------------------------------------------------------------------
 *
 * `withTenant` (src/lib/db.ts) answers "which tenant is asking". Thirty-five
 * call sites in src/** have no answer to give and are nevertheless correct:
 *
 *   - the API-key hash lookup that DISCOVERS the tenant (src/lib/api-auth.ts);
 *   - the GDPR Art. 15/20 export, scoped by userId across every tenant a data
 *     subject belongs to (src/actions/user/export-data.ts);
 *   - the platform-admin consoles, behind requirePlatformAdmin();
 *   - the cron fan-outs whose tenant set is the query's OUTPUT, not its input.
 *
 * Each one is recorded, with a reason read out of its own file, in
 * scripts/tenant-bypass-baseline.json.
 *
 * Locally the app connects as `fabrika` (SUPERUSER, BYPASSRLS), so all thirty-
 * five work by accident. Under `fabrika_app` (NOBYPASSRLS) they return ZERO
 * ROWS. That is measured, not feared — 15 Membership rows across 7 tenants read
 * back as 0, and every table behaves the same way. So on the day the app stops
 * being BYPASSRLS, API-key auth, the magic-token partner portal, the GDPR
 * export and the daily alert fan-out all fail SILENTLY: no error, an empty
 * result, and a correct-looking screen.
 *
 * ---------------------------------------------------------------------------
 * The shape, and why it is this shape
 * ---------------------------------------------------------------------------
 *
 *   await withSystemScope('platform-aggregate', 'plan-repository.countLive',
 *     (tx) => tx.subscription.count({ where: { status: 'ACTIVE' } }))
 *
 * `purpose` is one of SYSTEM_SCOPE_PURPOSES, matching the classes the baseline already
 * uses. `context` names the call site and travels into the log line, so a
 * cross-tenant read is attributable after the fact rather than anonymous.
 *
 * Inside, it opens a transaction and calls `enter_system_scope(purpose)`
 * (prisma/rls.sql), a SECURITY DEFINER function that validates the purpose
 * again in the database and flips `app.system_scope` with is_local => true.
 * Transaction-local is the whole safety story: there is no exit_system_scope,
 * because COMMIT and ROLLBACK are the exit and a caller cannot forget them.
 *
 * The RLS side is a separate PERMISSIVE policy named `system_scope`, ORed with
 * `tenant_isolation` rather than merged into it. `tenant_isolation` keeps its
 * exact wording, which matters beyond tidiness: scripts/rls-migrations.ts
 * compares every migration's copy of that policy to prisma/rls.sql byte for
 * byte, so rewording it would have turned nine migrations red.
 *
 * ---------------------------------------------------------------------------
 * What this is NOT
 * ---------------------------------------------------------------------------
 *
 * It is not a boundary against a compromised application process. Setting the
 * flag by hand no longer works: `app.system_scope` is USERSET, so `fabrika_app`
 * can still write it (`SET`, `set_config`, PGOPTIONS), but since
 * TASK-MUOGMQK3JAH4Y the policy also wants this transaction's seal in
 * `app.system_scope_token`, which only `enter_system_scope` can compute
 * (prisma/rls.sql, system_scope_open). What remains is that the app role may
 * CALL `enter_system_scope` — any listed purpose — so code that already runs
 * as us still gets in. The wrapper buys purpose validation, one greppable
 * entry point, a flag that cannot be forged, and a grant that ops can
 * `REVOKE EXECUTE` without a deploy. Same standing as `withTenant`, which can
 * equally set `app.tenant_id` to any tenant it likes.
 *
 * A hard boundary needs a SECOND connection under a role the tenant path does
 * not hold. That is a decision for a human and is written up as a 1-3-1 in
 * docs/agent-results/TASK-MTVTPVTEBCF5Z-de-fb.md §6. This signature is chosen so
 * that swapping the implementation later touches this file only: under the
 * second-role design `withSystemScope` hands back a client from a different
 * pool, and not one of its callers changes.
 *
 * ---------------------------------------------------------------------------
 * It cannot become a mute button
 * ---------------------------------------------------------------------------
 *
 * `pnpm rls:bypass-check` CHECK D counts every `withSystemScope(` in src/**, and
 * each one must be recorded in the baseline as kind "system-scope" with a
 * written reason. Moving a call from `prisma.x.find()` to `withSystemScope` does
 * not make it disappear from the gate; it moves it from one ratcheted list to
 * another. A new escape is red until a human writes down why it exists.
 */

/**
 * The closed set of reasons a query may leave its tenant scope.
 *
 * Duplicated in prisma/rls.sql's `enter_system_scope`, deliberately: the app
 * refuses an unknown purpose before the round trip and the database refuses it
 * again for anything that reaches it another way. tests/system-scope.live.test.ts
 * asserts the two lists are identical, so the duplication cannot drift.
 */
export const SYSTEM_SCOPE_PURPOSES = [
  /** The tenant is what the query LOOKS UP; nothing exists to scope to yet. */
  'tenant-discovery',
  /**
   * Scoped to one data subject across every tenant (GDPR): by userId, or for a
   * subject with no account, by the hash of their address (email opt-out, NG-42).
   */
  'subject-scoped',
  /** A platform-admin console, behind requirePlatformAdmin(). */
  'platform-admin',
  /** A question about the whole estate, whose answer is a number, not a tenant's rows. */
  'platform-aggregate',
  /** A cron fan-out whose tenant set is the query's output. */
  'cross-tenant-job',
  /**
   * An anonymous visitor's form: no account and no tenant (expert pre-registration, FO-45;
   * readiness contact request, NG-175).
   * The database opens only ExpertPreRegistration, ExpertFounderCounter, ExpertPreRegAttempt and
   * PublicLead for it (FO-52, NG-175, prisma/rls.sql system_scope_open); any other table
   * reads 0 rows and refuses writes.
   * In reverse, ExpertPreRegistration and ExpertPreRegAttempt open only for this purpose,
   * 'platform-admin', 'platform-aggregate' and 'cross-tenant-job' (FO-92); PublicLead only for this
   * purpose, 'platform-admin' and 'cross-tenant-job'; ProvinceLeadRoute only for 'platform-admin' and
   * 'cross-tenant-job' (NG-175).
   */
  'public-intake',
  /**
   * A tenant's M8 candidate query reading the expert pool as a directory (NG-52). The
   * database opens one thing for it: the view "ExpertDirectoryEntry" (NG-188, prisma/rls.sql),
   * the card columns of verified, visibility-consented ExpertPreRegistration rows. The base
   * table and every other table read 0 rows and refuse writes, so no personal-data column
   * (name, e-mail, ORCID, LinkedIn, IP or token hash) is reachable under this purpose.
   */
  'expert-directory',
  /**
   * The cookie banner's consent record (NG-9; its own purpose since NG-367 Ö-3, SEC NG-363).
   * The database opens CookieConsentRecord for it and nothing else: every other table reads 0
   * rows and refuses writes. In reverse, CookieConsentRecord opens only for this purpose,
   * 'platform-admin' and 'cross-tenant-job'; 'public-intake' no longer reaches it, and this
   * purpose does not reach the expert or readiness forms' tables.
   */
  'cookie-consent',
] as const;

export type SystemScopePurpose = (typeof SYSTEM_SCOPE_PURPOSES)[number];

declare const systemScopeBrand: unique symbol;
export type SystemScopeBrand = { readonly [systemScopeBrand]: true };

/**
 * The client {@link withSystemScope} hands its callback.
 *
 * Branded for the same reason {@link import('@/lib/db').TenantTx} is: a bare
 * `prisma` must not satisfy it, so a helper that takes a `SystemTx` cannot be
 * handed the unscoped singleton by accident. The brand is minted in exactly one
 * place — below, beside the `enter_system_scope` call that earns it.
 */
export type SystemTx = Prisma.TransactionClient & SystemScopeBrand;

/** Thrown when the purpose is not one of {@link SYSTEM_SCOPE_PURPOSES}. */
export class UnknownSystemScopePurposeError extends Error {
  readonly code = 'SYSTEM_SCOPE_PURPOSE_UNKNOWN';

  constructor(purpose: string) {
    super(
      `withSystemScope was called with purpose "${purpose}", which is not one of ` +
        `${SYSTEM_SCOPE_PURPOSES.join(', ')}. Leaving a tenant scope needs a reason from the list.`
    );
    this.name = 'UnknownSystemScopePurposeError';
  }
}

/**
 * Same as {@link withSystemScope}, but on an explicitly supplied client — so a
 * test can run the real thing through the `fabrika_app` connection, which is the
 * only place the policy is observable at all.
 */
export async function withSystemScopeOn<T>(
  client: PrismaClient,
  purpose: SystemScopePurpose,
  context: string,
  callback: (tx: SystemTx) => Promise<T>
): Promise<T> {
  if (!(SYSTEM_SCOPE_PURPOSES as readonly string[]).includes(purpose)) {
    throw new UnknownSystemScopePurposeError(String(purpose));
  }

  return client.$transaction(async (tx) => {
    // Parameterised, exactly like withTenantOn's set_config: the purpose is a
    // bound value and is never interpolated, even though it has just been
    // checked against a closed list.
    await tx.$executeRaw`SELECT enter_system_scope(${purpose})`;

    logger.debug('cross-tenant read', { purpose, context });

    // The brand is minted here and nowhere else — beside the statement that
    // makes the claim true.
    return callback(tx as SystemTx);
  }, {
    // Same wait as withTenantOn (DB_TX_MAX_WAIT_MS, default 2000). Without this
    // the Auth.jwt membership lookup kept Prisma's 2 s default (NG-274).
    // timeout is left at Prisma's default; the scope itself is unchanged.
    maxWait: dbTxMaxWaitMs,
  });
}

/**
 * NG-587 (owner decision 19.12, ADR-0013 §7): why this address may get a "User" row. Required, so a
 * new call site cannot compile without naming its proof.
 * - `google-verified`: Google reported `email_verified: true` for this very address; the adapter
 *   refuses a registration without it (src/lib/oauth-registration.ts, isProviderVerified).
 * - `operator`: a script an operator runs by hand (create-superadmin). The person can only get in
 *   later through a verified Google login.
 * - `demo`: the password-less demo sign-in, which cannot run in production (src/lib/demo-login.ts).
 */
export type IdentityEvidence = 'google-verified' | 'operator' | 'demo';

/** The values a registration may give the new "User" row. Nothing else reaches the database. */
export type IdentityUserInput = {
  email: string;
  /** Only `google-verified` stamps `User.emailVerified` (with the database clock). */
  evidence: IdentityEvidence;
  name?: string | null;
  image?: string | null;
  locale?: 'tr' | 'en' | null;
};

/**
 * NG-529 (ADR-0013 option C) — creates one "User" row INSIDE the caller's transaction.
 *
 * The identity tables ("User", "Account") refuse every write outside a sealed system scope
 * (prisma/rls.sql, identity_write_guard). Three registrations create the user in a transaction
 * that must stay one transaction with the tenant, membership and consent rows that follow it
 * (invitation accept, invite-code OAuth registration, credentials registration), and
 * `withSystemScope` opens its OWN transaction, so it cannot be used there.
 *
 * The app role cannot seal a scope (enter_system_scope is refused for fabrika_app), so the write
 * goes through `public.identity_create_user`: a SECURITY DEFINER function owned by fabrika_system
 * that seals for its own INSERT and writes the caller's scope settings back before it returns.
 * The caller's tenant scope and its atomicity are unchanged. The function cannot set
 * isPlatformAdmin, update an existing row or return a seal; the superadmin is promoted in a
 * separate platform-admin scope (scripts/create-superadmin.ts). Checks: prisma/rls.sql.
 */
export async function createIdentityUserIn(tx: Prisma.TransactionClient, input: IdentityUserInput): Promise<User> {
  const [row] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT public.identity_create_user(${input.email}::text, ${input.name ?? null}::text, ${input.image ?? null}::text,
                                       CASE WHEN ${input.evidence === 'google-verified'}::boolean THEN now() END, ${input.locale ?? null}::text) AS id`;
  if (!row) throw new Error('identity_create_user returned no id');
  return tx.user.findUniqueOrThrow({ where: { id: row.id } });
}

/**
 * Runs `callback` in a transaction where the `system_scope` RLS policy is open,
 * so a query may see rows belonging to every tenant.
 *
 * @param purpose Why this call is allowed to leave its tenant scope.
 * @param context Which call site this is, for the log line. Free text, stable.
 * @param callback The cross-tenant work. Keep it SMALL: everything inside runs
 *   with isolation off, so a scoped read that merely sits nearby belongs
 *   outside, in `withTenant`.
 */
export async function withSystemScope<T>(
  purpose: SystemScopePurpose,
  context: string,
  callback: (tx: SystemTx) => Promise<T>
): Promise<T> {
  // ADR-0013 (K-591685 = A): the second pool, logged in as fabrika_system. The app pool
  // (fabrika_app) is refused by enter_system_scope, so a sealed scope cannot be opened there.
  return withSystemScopeOn(systemDbClient(), purpose, context, callback);
}
