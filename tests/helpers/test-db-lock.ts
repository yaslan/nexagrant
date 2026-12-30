import pg from 'pg';

/** The text behind a lock's key (`SELECT pg_advisory_lock(hashtext(<this>))`), for a caller that takes it on its own connection. */
export function testDbLockKey(name: string): string {
  return `test:${name}`;
}

/**
 * TASK-MUN7B4ZIEBJML — serialises test files that share one database object.
 *
 * Vitest runs files in parallel against one database. Two kinds of sharing
 * made the full suite flaky:
 *
 * - A shared row. The one platform `SystemAlert` counter that
 *   note_agency_invite_rejection() bumps for an unknown invite code is read,
 *   bumped and put back by two files. Interleaved, one deletes the row the
 *   other is counting on and the next bump opens a fresh row at 1
 *   (`expected 1 to be greater than or equal to 2`).
 * - DDL on a shared table. `DROP TRIGGER … ON "AgencyInviteCode"` needs an
 *   ACCESS EXCLUSIVE lock; while it queues, even a plain read of the table
 *   queues behind it, and a test running under a short `lock_timeout` fails
 *   with 55P03 on a statement that has nothing to do with the trigger.
 *
 * The lock is a Postgres session advisory lock on its own connection, so it
 * holds across files and worker processes, and it drops by itself if the
 * connection dies. Hold it for the whole read-act-restore (or create-drop).
 */
export async function withTestDbLock<T>(url: string, name: string, fn: () => Promise<T>): Promise<T> {
  return withTestDbLocks(url, [name], fn);
}

/**
 * Several locks on ONE connection, taken in the order given and released together when `fn` ends.
 * Use it where a test needs more than one lock: the order is the caller's, and it must be the
 * lock order documented on each constant (PUBLIC_LEAD_TABLE_LOCK → EXPERT_DIRECTORY_POLICY_LOCK →
 * COOKIE_CONSENT_RECORD_LOCK → EXPERT_PREREG_ATTEMPT_LOCK).
 */
export async function withTestDbLocks<T>(url: string, names: readonly string[], fn: () => Promise<T>): Promise<T> {
  // NG-663 (B-3): the same registration and release as holdTestDbLocks, so a body that times out while
  // the lock is still queued is ended by releaseAbandonedTestDbLocks like any other held lock.
  const client = await takeLocks(url, names);
  let result: T;
  try {
    result = await fn();
  } catch (error) {
    // The body's own error is the one to report; a lost lock is reported by the release only on success.
    await dropLocks(client).catch(() => {});
    throw error;
  }
  await dropLocks(client);
  return result;
}

/** The shared counter behind note_agency_invite_rejection() for unknown codes. */
export const UNKNOWN_INVITE_COUNTER_LOCK = 'SystemAlert:agency.invite.rejected.unknown';

/** Test-only triggers on "AgencyInviteCode", and tests that must not queue behind them. */
export const AGENCY_INVITE_CODE_DDL_LOCK = 'AgencyInviteCode:ddl';

/**
 * upsertPublicSectorPlans() rewrites each version's PlanFeature rows (delete,
 * then create). Four files seed it in parallel; interleaved, two writers leave
 * 6 rows where 3 belong. Hold this around the seed and any read of those rows.
 */
export const PUBLIC_SECTOR_PLANS_LOCK = 'PlanFeature:public-sector';

/**
 * scripts/apply-migrations.sh refuses to run while a stored default for
 * app.system_scope reaches its database: one on that database, or a role-wide
 * one (pg_db_role_setting.setdatabase = 0), which reaches every database.
 * migration-owner-chain.live stores a role-wide one on its own owner role for a
 * few seconds, so two gates on one Postgres would still break each other's
 * chain runs (FO-27; FO-34 only stopped other databases' defaults counting).
 * Held for that whole file, on the admin session. The advisory lock lives in
 * one database, so gates pointed at different databases are not serialised.
 */
export const MIGRATION_OWNER_CHAIN_LOCK = 'cluster:app.system_scope-defaults';

/**
 * FO-66 — runPartnerSearchIngestion against the live database. Two files run it
 * (partner-search-ingest.live, partner-search-acceptance.live): one counts
 * PartnerSearchIngestionRun rows around a no-op run and deletes every
 * `partner_search_adapter` alert, the other raises those alerts. Each holds this
 * for the whole file.
 */
export const PARTNER_SEARCH_INGESTION_LOCK = 'PartnerSearch:ingestion';

/**
 * The lock held from a `beforeAll` to its `afterAll`, for a file that shares a
 * database object in every test. Returns the release; call it in `afterAll`.
 */
export async function holdTestDbLock(url: string, name: string): Promise<() => Promise<void>> {
  return holdTestDbLocks(url, [name]);
}

/**
 * NG-663: every connection holdTestDbLock(s) opened and has not released. When a file's beforeAll
 * times out while the lock is still queued, the file never gets its release back, so the queued
 * session stays. Measured on the NG-663 database: once the holder let go, that session took the
 * lock and kept it (a third session got pg_try_advisory_lock = false). releaseAbandonedTestDbLocks()
 * ends them; tests/helpers/release-abandoned-db-locks.ts calls it in an afterAll of every file.
 */
interface HeldLock {
  url: string;
  /** The backend this connection runs in, while it is alive: pid plus backend_start, so a reused pid is never ended. */
  backend: { pid: number; started: string } | null;
  /** The error that ended the connection while it still held or was queued for the lock (NG-663 B-1). */
  lostError: Error | null;
}

const openHeldLocks = new Map<pg.Client, HeldLock>();

async function takeLocks(url: string, names: readonly string[]): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  client.on('error', (error) => onLockConnectionError(client, error));
  await client.connect();
  try {
    // The backend pid is needed before the first lock query: a queued request cannot be asked for it later.
    // backend_start tells a later check that the pid still is this connection (NG-663 B-5).
    const { rows } = await client.query<{ pid: number; started: string }>(
      'SELECT pg_backend_pid() AS pid, (SELECT backend_start::text FROM pg_stat_activity WHERE pid = pg_backend_pid()) AS started',
    );
    const row = rows[0]!;
    openHeldLocks.set(client, { url, backend: { pid: row.pid, started: row.started }, lostError: null });
    for (const name of names) await client.query('SELECT pg_advisory_lock(hashtext($1))', [testDbLockKey(name)]);
  } catch (error) {
    openHeldLocks.delete(client);
    await client.end().catch(() => {});
    throw error;
  }
  return client;
}

/**
 * Ends the lock connection. If it was lost while it held or waited for the lock, the lock was not held for the
 * whole body, so this throws (NG-663 B-1). The call is not a release of an abandoned connection: those are ended
 * by releaseAbandonedTestDbLocks, which does not throw for them.
 */
async function dropLocks(client: pg.Client): Promise<void> {
  const held = openHeldLocks.get(client);
  openHeldLocks.delete(client);
  await client.end().catch(() => {});
  if (held?.lostError) throw lostLockError(held.lostError);
}

function lostLockError(cause: Error): Error {
  return new Error(`test-db-lock: a held test DB lock was lost before it was released: ${cause.message}`, { cause });
}

/**
 * Ends the backend of a connection that is still queued. `client.end()` alone does not reach it: a backend
 * waiting in pg_advisory_lock does not read its socket, so the Terminate message waits until the lock is
 * granted (NG-663 measurement: the queued session stayed in pg_stat_activity until the holder let go).
 * It ends the backend only if the pid still has the recorded backend_start (NG-663 B-5).
 */
async function terminateBackend(url: string, backend: { pid: number; started: string }): Promise<void> {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = $1 AND backend_start::text = $2',
      [backend.pid, backend.started],
    );
  } finally {
    await admin.end().catch(() => {});
  }
}

/**
 * NG-663 measurement: pg_terminate_backend ends a backend that holds an idle lock connection (or a queued one)
 * and the pg.Client then emits 'error' ("terminating connection due to administrator command", "Connection
 * terminated unexpectedly"). With no 'error' listener Node throws it as an uncaught exception, which fails the
 * file that calls the release. Clients this module ends on purpose are listed here; their error is expected.
 * Any other error is kept on the record (lostError) and reported by the release (NG-663 B-1).
 */
const abandoning = new WeakSet<pg.Client>();

function onLockConnectionError(client: pg.Client, error: Error): void {
  if (abandoning.has(client)) return;
  const held = openHeldLocks.get(client);
  if (!held) return;
  held.lostError ??= error;
  held.backend = null; // the connection is gone: its pid is no longer one to end
  console.error(`test-db-lock: a held lock connection failed and lost its lock: ${error.message}`);
}

/**
 * Ends every held or queued lock connection that was never released (see openHeldLocks). Safe to call twice.
 * Throws if a connection was lost while it held or waited for the lock and no release call reported it (NG-663 B-1).
 */
export async function releaseAbandonedTestDbLocks(): Promise<void> {
  const entries = [...openHeldLocks];
  openHeldLocks.clear();
  for (const [client] of entries) abandoning.add(client);
  const lost: Error[] = [];
  // Newest first, one at a time: a queued waiter is registered after the holder it waits for, so it is
  // ended before the holder releases the lock. Ended in parallel, a waiter could be granted the lock in the
  // instant the holder's backend dies (NG-663 probe: the waiter then resolved as if it held the lock).
  for (const [client, held] of entries.reverse()) {
    if (held.lostError) lost.push(held.lostError);
    if (held.backend) await terminateBackend(held.url, held.backend).catch(() => {});
    await client.end().catch(() => {});
  }
  const first = lost[0];
  if (first) throw lostLockError(first);
}

/**
 * NG-575: the same as holdTestDbLock, for several locks at once, held from a `beforeAll` to its
 * `afterAll`. They are taken in the order given, on one connection; the release closes it, which
 * drops every session lock it holds. A file holds INTAKE_DDL_LOCKS (lock order: see
 * COOKIE_CONSENT_RECORD_LOCK) so a `rls:verify` measurement in it never reads a table while another
 * file rewrites that table's policies (the deadlock and the "tenant isolation not applied" run).
 */
export async function holdTestDbLocks(url: string, names: readonly string[]): Promise<() => Promise<void>> {
  const client = await takeLocks(url, names);
  return () => dropLocks(client);
}

/**
 * purgeExpiredInterregText() is cross-tenant and date-driven: a run from one live file empties the
 * due texts another file is counting. m17-text-retention.live and m17-interreg-fo191.live hold this
 * for their whole file (beforeAll → afterAll), so neither one's purge can take the other's rows.
 */
export const M17_INTERREG_TEXT_PURGE_LOCK = 'M17:interreg-text-purge';

/**
 * NG-131: the notification e-mail outbox is cross-tenant: a send run in one file also drains the
 * rows another file just queued. notification-preferences.live and notification-email-concurrency.live
 * hold this for their whole file.
 */
export const NOTIFICATION_OUTBOX_LOCK = 'NotificationEmailItem:outbox';

/**
 * NG-384 (NG-382 follow-up): the Stripe webhook files that write the subscription, add-on, credit
 * and event-log rows of their own tenant and wipe them in afterAll. Held by the file for its whole
 * run (beforeAll → afterAll) so its wipe cannot queue behind, or interleave with, another run of
 * the same write path on that database. Taken by stripe-webhook-idempotency-rls.live and by the
 * internal-plan live suite, which drives the same syncStripeSubscription path.
 */
export const STRIPE_WEBHOOK_LIVE_LOCK = 'StripeEventLog:webhook-live';

/**
 * NG-52 / NG-188: rls-verify-system-scope-policy-set.live replaces the "ExpertDirectoryEntry"
 * view (prisma/rls.sql) with a mutated one for one rls:verify run, so fabrika_app's directory
 * reads on that database see the mutation meanwhile. system-scope.live's expert-directory reads
 * hold this around their read, the policy-set test around replace -> restore. (The name is the
 * NG-52 one, when the directory was the expert_directory policy.)
 *
 * NG-285: the same file's NG-191 arms also commit an expert_directory policy on the base table
 * "ExpertPreRegistration". The AS RESTRICTIVE one has no TO clause, so for every role and every
 * purpose but 'expert-directory' each SELECT there returns 0 rows until it is dropped (INSERT
 * still passes). Every live read of that base table through fabrika_app holds this lock: the
 * expert-prereg files for the whole file (acquireExpertPreRegLiveLock), system-scope.live around
 * each read.
 */
export const EXPERT_DIRECTORY_POLICY_LOCK = 'ExpertPreRegistration:expert_directory';

/**
 * NG-346: rls-verify-system-scope-policy-set.live runs the NG-183 DO block of prisma/rls.sql on the
 * shared database: it DROPs every stray policy on every system_scope table (ACCESS EXCLUSIVE on
 * "PublicLead" and "ProvinceLeadRoute") and its dropStrays() drops expert_directory. Run next to
 * the public-lead and province-route live files it produced a real deadlock (Postgres log, 23.11.2026:
 * the DROP POLICY on PublicLead waited on ProvinceLeadRoute while a province SELECT held AccessShare
 * there and waited on PublicLead). The province-route and public-lead-stuck live files hold this lock for
 * their whole file (beforeAll → afterAll), and so does the policy-set file: the DDL never runs while
 * one of them reads or writes. Other PublicLead files do not take it yet.
 */
export const PUBLIC_LEAD_TABLE_LOCK = 'PublicLead:ddl';

/**
 * NG-399 (K3-5 / lock gap): the NG-243 intake block of prisma/rls.sql (intakeBlock() in the policy-set
 * file) and the NG-183 block DROP/CREATE policies on "CookieConsentRecord" and "ExpertPreRegAttempt" as
 * well as on PublicLead and ExpertPreRegistration. Until now no constant covered those two tables, so a
 * DDL run could queue behind (or under) a reader of them. Held by the DDL tests, and for their whole
 * file by the cookie-consent live files (cookie-consent-record, cookie-consent-retention) and by the
 * expert-prereg-app-role file for ExpertPreRegAttempt.
 *
 * Lock order (every holder, always): PUBLIC_LEAD_TABLE_LOCK → EXPERT_DIRECTORY_POLICY_LOCK →
 * COOKIE_CONSENT_RECORD_LOCK → EXPERT_PREREG_ATTEMPT_LOCK. A file that holds one of the later locks
 * never waits for an earlier one, so no wait cycle can form between the files.
 */
export const COOKIE_CONSENT_RECORD_LOCK = 'CookieConsentRecord:ddl';

/** See COOKIE_CONSENT_RECORD_LOCK (NG-399): ExpertPreRegAttempt, the per-IP submission counter. */
export const EXPERT_PREREG_ATTEMPT_LOCK = 'ExpertPreRegAttempt:ddl';

/**
 * NG-399: the locks the intake DDL block (intakeBlock() and ng183Block()) touches, in lock order. Used
 * by the watchdog's restore list too, so the restore and the test take them in the same order.
 */
export const INTAKE_DDL_LOCKS = [PUBLIC_LEAD_TABLE_LOCK, EXPERT_DIRECTORY_POLICY_LOCK, COOKIE_CONSENT_RECORD_LOCK, EXPERT_PREREG_ATTEMPT_LOCK] as const;

/**
 * NG-646 R-1: a test that takes INTAKE_DDL_LOCKS only around its own check-rls-live run may queue behind
 * the other holders for a while (the file-long holders of the intake locks). That wait is added to the
 * test's own timeout, and it is not counted in the test's bounded-time measurement.
 */
export const INTAKE_LOCK_WAIT_MS = 600_000;
