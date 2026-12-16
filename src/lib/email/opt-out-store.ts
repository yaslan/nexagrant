import { prisma } from '@/lib/db';
import { withSystemScope, type SystemTx } from '@/lib/system-scope';
import { insertContactBlock } from './contact-block';
import { emailOptOutHash, legacyEmailOptOutHash, type OptOutPayload, type ResubscribePayload } from './opt-out';
import { emailOptOutSecret } from '@/lib/env';
import { requireActionId } from '@/lib/required-id';

/**
 * The record of who opted out (NG-42), in `AuditEvent`, with
 * `target` = the address hash. Never the address.
 *
 * An unsubscribe has `tenantId` NULL because it binds every tenant; a decline
 * carries the tenant it was given to. NULL-tenant rows are invisible to a
 * tenant session (prisma/rls.sql), so both directions go through the system
 * scope: the recipient has no account, and what is being looked up is that
 * data subject's own choice.
 *
 * `AuditEvent` until the outbox of DV-07 exists; no job deletes from it.
 * NG-502 Ö-1: a lift is a NEW row (`email.resubscribed`), never a delete. An opt-out counts
 * only if it was written after the newest lift of the same address.
 *
 * NG-502 B-2: every row's `createdAt` comes from ONE clock, the database's
 * (`clock_timestamp()`, read under the target lock), and is forced strictly after the newest
 * row already written for the same target (see {@link monotonicAfter}). So the order of the rows
 * is the order of their writes, and two rows never share a time. The application clock is not used.
 */

export const EMAIL_UNSUBSCRIBED = 'email.unsubscribed';
export const EMAIL_DECLINED = 'email.declined';
export const EMAIL_RESUBSCRIBED = 'email.resubscribed';

/** Every row that says something about an address's opt-out state. */
const OPT_OUT_STATE_TYPES = [EMAIL_UNSUBSCRIBED, EMAIL_DECLINED, EMAIL_RESUBSCRIBED] as const;

/**
 * NG-522: the advisory lock on an opt-out TARGET (the address HMAC, or the NG-42 SHA-256 of a
 * link issued before NG-502). claimFirstContact takes it for both targets of the recipient,
 * after its subject lock. Every opt-out write takes it too, so a decline (which carries no
 * subject) can no longer commit between a claim's read and its ledger row.
 *
 * Lock order, the same everywhere: subject lock (namespace 54), then target locks (namespace 55).
 * A writer that holds only a target lock never waits for a subject lock, so no cycle can form.
 */
export const OPT_OUT_TARGET_LOCK_NAMESPACE = 55;

export async function lockOptOutTarget(tx: SystemTx, target: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${target}, ${OPT_OUT_TARGET_LOCK_NAMESPACE}::bigint))`;
}

/**
 * NG-502 B-2: the time for a new row. `latest` is the newest opt-out-state row of the same
 * target(s), or `null`. The database clock wins unless it is not after `latest`; then the row goes
 * 1 ms after `latest`. Stored times have millisecond precision, so the step is 1 ms. Pure.
 */
export function monotonicAfter(clock: Date, latest: Date | null): Date {
  if (latest && latest.getTime() >= clock.getTime()) return new Date(latest.getTime() + 1);
  return new Date(clock.getTime());
}

/**
 * The database's clock (`clock_timestamp()`: the real time now, not the start of the transaction).
 * Takes any client: a bare clock read touches no table and no tenant, so it needs no scope.
 */
async function databaseNow(client: Pick<typeof prisma, '$queryRaw'>): Promise<Date> {
  const rows = await client.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  const now = rows[0]?.now;
  if (!(now instanceof Date)) throw new Error('databaseNow: clock_timestamp() returned no time');
  return now;
}

/** The newest opt-out-state row (opt-out or lift) among `targets`, or `null`. */
async function newestStateAt(tx: SystemTx, targets: string[]): Promise<Date | null> {
  const row = await tx.auditEvent.findFirst({
    where: { type: { in: [...OPT_OUT_STATE_TYPES] }, target: { in: targets } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  return row?.createdAt ?? null;
}

/**
 * NG-502 Ö-1: the time of the newest lift among `targets`, or `null` when the address was never
 * lifted. An opt-out written before it is void; one written after it is in force.
 */
async function liftedSince(tx: SystemTx, targets: string[]): Promise<Date | null> {
  const row = await tx.auditEvent.findFirst({
    where: { tenantId: null, type: EMAIL_RESUBSCRIBED, target: { in: targets } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  return row?.createdAt ?? null;
}

function afterLift(since: Date | null): { createdAt?: { gt: Date } } {
  return since ? { createdAt: { gt: since } } : {};
}

/**
 * Records the choice once. A second click, or the mail client's retry, adds nothing.
 * A click after a lift is recorded again: the lift has voided the earlier one.
 */
export async function recordOptOut(payload: OptOutPayload): Promise<void> {
  const unsubscribe = payload.kind === 'unsubscribe';
  const type = unsubscribe ? EMAIL_UNSUBSCRIBED : EMAIL_DECLINED;
  const tenantId = unsubscribe ? null : payload.tenantId;
  try {
    await withSystemScope('subject-scoped', 'email.opt-out.record', async (tx) => {
      // NG-97 Ö2: the same advisory lock as claimFirstContact (first-contact-store.ts, key
      // hashtextextended(subjectHash, 54)). An opt-out written while a claim for this person is
      // between its read and its ledger row would otherwise be missed by that claim. Only an
      // unsubscribe carries the subject HMAC (OptOutPayload.subject); a decline has no key here.
      if (payload.subject) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${payload.subject}, 54))`;
      // NG-522: the target lock covers the decline too (and an unsubscribe without a subject).
      await lockOptOutTarget(tx, payload.hash);
      const since = await liftedSince(tx, [payload.hash]);
      const existing = await tx.auditEvent.findFirst({
        where: { tenantId, type, target: payload.hash, ...afterLift(since) },
        select: { id: true },
      });
      // NG-54 (lawyer Q6): an unsubscribe that carries the HMAC also lands on the platform-wide
      // block list, in the same transaction. Idempotent on its own, so it runs before the early return:
      // a second click on a link whose first click predates NG-54 still adds the block.
      if (unsubscribe && payload.subject) await insertContactBlock(tx, payload.subject, 'opt-out-link');
      if (existing) return;
      // NG-502 B-2: one clock (the database's), forced after the newest row of this target.
      const createdAt = monotonicAfter(await databaseNow(tx), await newestStateAt(tx, [payload.hash]));
      await tx.auditEvent.create({ data: { tenantId, type, target: payload.hash, data: { source: payload.source }, createdAt } });
    });
  } catch (error) {
    // The organisation was deleted after the mail went out: there is no one
    // left to decline, and the recipient must not see an error for it.
    if ((error as { code?: unknown }).code === 'P2003') return;
    throw error;
  }
}

/**
 * NG-502 B-1: the `iat` of a new lift link. A link signed before the newest opt-out-state row of its
 * address is stale (see {@link liftOptOut}), and that row was stamped by the DATABASE clock. So the
 * application clock is not enough on its own: the link takes the later of the two, and it can never
 * be older than a row written just before it. A skew beyond RESUBSCRIBE_CLOCK_SKEW_MS is refused by
 * the verifier (fail closed), not trusted.
 */
export async function resubscribeIssuedAt(): Promise<number> {
  const dbNow = await databaseNow(prisma);
  return Math.max(Date.now(), dbNow.getTime());
}

/**
 * NG-502 B-1 (B): is the address blocked for the recipient's own request? Blocked means what a lift
 * would undo: the ContactBlock row (the platform-wide list) or an opt-out in force on either target,
 * for any tenant. Reads under the subject scope; the answer is only ever used to decide whether a mail
 * goes out, never returned to the requester.
 */
export async function resubscribeBlocked(email: string, subject: string): Promise<boolean> {
  const secret = emailOptOutSecret();
  if (!secret) return false;
  return withSystemScope('subject-scoped', 'email.opt-out.request', async (tx) => {
    const targets = [...new Set([emailOptOutHash(email, secret), legacyEmailOptOutHash(email)])];
    // NG-552 Ö-1: no early return on a block. A blocked and an unblocked address run the same three
    // reads (block, lift, opt-out), so the time the answer takes does not reveal the block list.
    const block = await tx.contactBlock.findUnique({ where: { subjectHash: requireActionId(subject, 'subjectHash') }, select: { subjectHash: true } });
    const after = afterLift(await liftedSince(tx, targets));
    const row = await tx.auditEvent.findFirst({
      where: {
        OR: [
          { tenantId: null, type: EMAIL_UNSUBSCRIBED, target: { in: targets }, ...after },
          { type: EMAIL_DECLINED, target: { in: targets }, ...after },
        ],
      },
      select: { id: true },
    });
    return block !== null || row !== null;
  });
}

/** What {@link liftOptOut} did: `lifted` (rows written), `nothing` (no opt-out or block to lift; nothing written), `stale` (the token is superseded). */
export type LiftOutcome = 'lifted' | 'nothing' | 'stale';

/**
 * NG-502 Ö-1 (patron K-591715 = C, "all paths"): the recipient lifts their own opt-out. In one
 * locked transaction, in the lock order above: a token is refused if it is stale (below), the
 * ContactBlock row goes (the block list, every tenant), and, only when there was something to
 * lift, an `email.resubscribed` row is written for each target of the address. Nothing is deleted
 * from AuditEvent: the earlier opt-out rows stay, and {@link optedOutIn} reads them as void.
 *
 * NG-502 D-3, a token is stale when (a) a lift already used this same token (`data.issuedAt`
 * equal; the replay check does not depend on any clock), or (b) it was signed before the newest
 * opt-out-state row of the address, so an old link cannot lift a later opt-out.
 * NG-502 D-4: with no ContactBlock and no opt-out in force, nothing is written (idempotent; a
 * repeated POST adds no AuditEvent row).
 */
export async function liftOptOut(payload: ResubscribePayload): Promise<LiftOutcome> {
  return withSystemScope('subject-scoped', 'email.opt-out.resubscribe', async (tx): Promise<LiftOutcome> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${payload.subject}, 54))`;
    // NG-502 B-1 (A): a link from the result page carries the HMAC for both fields (the address is not
    // known there), so the targets are de-duplicated: one row per target, never two for one.
    const targets = [...new Set([payload.hash, payload.legacyHash])];
    for (const target of targets) await lockOptOutTarget(tx, target);

    const newest = await newestStateAt(tx, targets);
    if (newest && payload.issuedAt < newest.getTime()) return 'stale';
    const replayed = await tx.auditEvent.findFirst({
      where: { tenantId: null, type: EMAIL_RESUBSCRIBED, target: { in: targets }, data: { path: ['issuedAt'], equals: payload.issuedAt } },
      select: { id: true },
    });
    if (replayed) return 'stale';

    const since = await liftedSince(tx, targets);
    const optOutInForce = await tx.auditEvent.findFirst({
      where: {
        OR: [
          { tenantId: null, type: EMAIL_UNSUBSCRIBED, target: { in: targets }, ...afterLift(since) },
          { type: EMAIL_DECLINED, target: { in: targets }, ...afterLift(since) },
        ],
      },
      select: { id: true },
    });
    const block = await tx.contactBlock.deleteMany({ where: { subjectHash: requireActionId(payload.subject, 'subjectHash') } });
    if (!optOutInForce && block.count === 0) return 'nothing';

    const at = monotonicAfter(await databaseNow(tx), newest);
    for (const target of targets) {
      await tx.auditEvent.create({
        data: { tenantId: null, type: EMAIL_RESUBSCRIBED, target, data: { source: 'self-service', issuedAt: payload.issuedAt }, createdAt: at },
      });
    }
    return 'lifted';
  });
}

/**
 * The opt-out lookup on a transaction the caller already holds (inside its system scope). Lets
 * the NG-54 claim read the opt-out under its advisory lock (NG-97 review B5).
 *
 * Reads both targets (NG-502 Ö-3): the HMAC an opt-out gets now, and the NG-42
 * SHA-256 of opt-outs recorded before it. An opt-out older than the address's
 * newest lift (NG-502 Ö-1) does not count. Without the secret the HMAC cannot be
 * computed, so the answer is "opted out" (fail closed): a mail that cannot be
 * checked is not sent. A failed read throws, and the caller sends nothing.
 */
export async function optedOutIn(tx: SystemTx, email: string, tenantId: string): Promise<boolean> {
  const secret = emailOptOutSecret();
  if (!secret) return true;
  const targets = [emailOptOutHash(email, secret), legacyEmailOptOutHash(email)];
  const after = afterLift(await liftedSince(tx, targets));
  const row = await tx.auditEvent.findFirst({
    where: {
      OR: [
        { tenantId: null, type: EMAIL_UNSUBSCRIBED, target: { in: targets }, ...after },
        { tenantId, type: EMAIL_DECLINED, target: { in: targets }, ...after },
      ],
    },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Whether a first message to `email` on behalf of `tenantId` must not be sent (see {@link optedOutIn}).
 * Without the secret it answers before opening a transaction: unconfigured is "opted out" even
 * when the database is unreachable.
 */
export async function isEmailOptedOut(email: string, tenantId: string): Promise<boolean> {
  if (!emailOptOutSecret()) return true;
  return withSystemScope('subject-scoped', 'email.opt-out.check', (tx) => optedOutIn(tx, email, tenantId));
}
