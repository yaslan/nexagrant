import { prisma } from '@/lib/db';
import { contactSubjectHashKey, emailOptOutSecret } from '@/lib/env';
import { logger } from '@/lib/logger';
import { requireActionId } from '@/lib/required-id';
import { withSystemScope } from '@/lib/system-scope';
import { insertContactBlock, type ContactBlockSource } from './contact-block';
import {
  contactSubjectHash,
  crossTenantCooldownActive,
  parseCooldownDays,
  type FirstContactCheck,
} from './first-contact';
import { emailOptOutHash, legacyEmailOptOutHash } from './opt-out';
import { lockOptOutTarget, optedOutIn } from './opt-out-store';

/**
 * NG-54 — the database side of the first-message rules (src/lib/email/first-contact.ts).
 *
 * Every read and write here is about ONE person, found by the HMAC of their address, across
 * every tenant: withSystemScope('subject-scoped'), like the NG-42 opt-out record. What leaves
 * this file is a yes/no and a reason; another tenant's id or date never does.
 *
 * Fail closed: with no HMAC key or no usable cooldown setting the answer is `not-configured`
 * and no first message may go out.
 */

/** The PlatformSetting row of lawyer Q5's period (days). Seeded by add-first-contact-rules.sql. */
export const FIRST_CONTACT_COOLDOWN_SETTING = 'first_contact_cooldown_days';

/** The cooldown in days, or `null` when the row is missing, unusable or cannot be read. */
export async function readFirstContactCooldownDays(): Promise<number | null> {
  try {
    const row = await prisma.platformSetting.findUnique({
      where: { key: FIRST_CONTACT_COOLDOWN_SETTING },
      select: { value: true },
    });
    return parseCooldownDays(row?.value);
  } catch (error) {
    logger.error('[first-contact] could not read the cooldown setting', { error: error instanceof Error ? error.name : 'unknown' });
    return null;
  }
}

interface FirstContactInput {
  tenantId: string;
  /** The recipient, bare or `Name <address>`. Hashed here; never stored or logged. */
  email: string;
  now?: Date;
}

async function decide(input: FirstContactInput, record: boolean): Promise<FirstContactCheck> {
  const { tenantId, email, now = new Date() } = input;
  if (tenantId.trim() === '') throw new Error('first-contact: tenantId is required');
  const key = contactSubjectHashKey();
  const days = await readFirstContactCooldownDays();
  // NG-502 Ö-6: without the opt-out key the suppression check cannot answer, so this is
  // `not-configured` (the setup is missing), not `blocked` (the recipient opted out).
  const secret = emailOptOutSecret();
  if (!key || days === null || secret === null) return { ok: false, reason: 'not-configured' };

  const subjectHash = contactSubjectHash(email, key);
  // NG-522: the two targets an opt-out of this address can carry (the HMAC, and the NG-42 SHA-256
  // of a link issued before NG-502). Both are locked below, in this order, after the subject lock.
  const optOutTargets = [emailOptOutHash(email, secret), legacyEmailOptOutHash(email)];
  // Two-step boundary, on purpose. This DB pre-filter is `gte` (wide): a row dated exactly
  // `now - days` comes back. The decision is `>` inside crossTenantCooldownActive: for another
  // tenant the period is over at exactly `days`. Do NOT change the filter to `gt` alone: the
  // sender's own row at that exact instant feeds `ownInWindow` below, and `gt` would change it.
  const windowStart = new Date(now.getTime() - days * 86_400_000);
  return withSystemScope('subject-scoped', record ? 'first-contact.claim' : 'first-contact.check', async (tx) => {
    // Two tenants claiming the same person at the same moment queue here, so only one wins.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${subjectHash}, 54))`;
    // NG-522: an opt-out written during this claim's read (a decline, which has no subject lock)
    // queues on the target lock; it commits before or after this claim, never between its read
    // and its ledger row.
    // O-2: this also runs on the check path (`record === false`, `checkFirstContact`), which has no
    // ledger row to protect and no caller yet. There it only waits longer behind an in-flight
    // decline; the answer is unchanged. Kept on purpose so check and claim read the same way.
    for (const target of optOutTargets) await lockOptOutTarget(tx, target);
    const block = await tx.contactBlock.findUnique({ where: { subjectHash }, select: { subjectHash: true } });
    if (block) return { ok: false, reason: 'blocked' } as const;
    // NG-42 records: an unsubscribe (every tenant) or a decline of this tenant, made before
    // ContactBlock existed or through a link that carried no HMAC. Read in the same locked
    // transaction as the block and the cooldown, so the check and the ledger row are one decision
    // (NG-97 review B5). The lock serialises claims only; an opt-out written without the lock is
    // still a race with a send that began earlier, as before.
    if (await optedOutIn(tx, email, tenantId)) return { ok: false, reason: 'blocked' } as const;
    const recent = await tx.firstContact.findMany({
      where: { subjectHash, sentAt: { gte: windowStart } },
      select: { tenantId: true, sentAt: true },
    });
    if (crossTenantCooldownActive(recent, tenantId, now, days)) return { ok: false, reason: 'wait' } as const;
    // Lawyer Q5: the period is pinned to the FIRST message. This tenant's own row already in the
    // window means this is a follow-up of that same sequence: answer ok, write nothing, so the
    // window does not move forward.
    const ownInWindow = recent.some((r) => r.tenantId === tenantId);
    if (record && !ownInWindow) await tx.firstContact.create({ data: { tenantId, subjectHash, sentAt: now } });
    return { ok: true } as const;
  });
}

/** Read-only: may `tenantId` send `email` a first message now? For a draft screen. */
export function checkFirstContact(input: FirstContactInput): Promise<FirstContactCheck> {
  return decide(input, false);
}

/**
 * The check, and on `ok` the ledger row, in one locked transaction. Call it right before the
 * first message goes to SMTP. A send that then fails still holds the period for other tenants:
 * the conservative side of lawyer Q5.
 *
 * Gün 5/10/14 takipleri claim/check ÇAĞIRMAZ: they are not first messages and do not extend
 * or reopen the period. The period is pinned to the tenant's first message in the window.
 */
export function claimFirstContact(input: FirstContactInput): Promise<FirstContactCheck> {
  return decide(input, true);
}

/** Lawyer Q6: no tenant may send `email` a first message any more. `false` = no key configured. */
export async function blockContact(email: string, source: ContactBlockSource): Promise<boolean> {
  const key = contactSubjectHashKey();
  if (!key) return false;
  const subjectHash = contactSubjectHash(email, key);
  await withSystemScope('subject-scoped', 'first-contact.block', (tx) => insertContactBlock(tx, subjectHash, source));
  return true;
}

/**
 * Lawyer Q6: removes the ContactBlock row ONLY. A person's own lift goes through
 * `liftOptOut` (src/lib/email/opt-out-store.ts, NG-502 Ö-1): it also voids the AuditEvent opt-outs,
 * which this function cannot reach. Calling this alone leaves an address opted out.
 *
 * @deprecated NG-502 D-5: a lift is `liftOptOut` (src/lib/email/opt-out-store.ts). This removes only
 * the block row; an AuditEvent opt-out stays in force, so the address remains opted out. Do not add a caller.
 */
export async function unblockContactBySubject(subjectHash: string): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(subjectHash)) throw new Error('unblockContactBySubject: subjectHash is not an HMAC-SHA256 hex digest');
  await withSystemScope('subject-scoped', 'first-contact.unblock', (tx) =>
    tx.contactBlock.deleteMany({ where: { subjectHash: requireActionId(subjectHash, 'subjectHash') } })
  );
}
