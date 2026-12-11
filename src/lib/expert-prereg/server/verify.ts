import type { PrismaClient } from '@prisma/client';
import { prisma, systemDbClient } from '@/lib/db';
import { withSystemScopeOn } from '@/lib/system-scope';
import { hashSecretToken } from '@/lib/secret-token';
import { EXPERT_PREREG_LOCK_KEY, FOUNDER_SEAT_LIMIT } from './constants';
import { lastFounderNumberGiven, recordFounderNumberGiven } from './founder-counter';
import { verifyByToken } from './token-writes';

/**
 * FO-19 (TASK-MVBIXPP33UK1B) — the link in the verification mail. Verifies the
 * expert and, for the first {@link FOUNDER_SEAT_LIMIT} verified experts, gives
 * the founder number ("Kurucu Uzman").
 *
 * The number is taken under the same advisory lock as the registration, and the
 * column is unique, so two verifications cannot share a number. It comes from the
 * founder counter (./founder-counter.ts, FO-50), not from the rows, so a number
 * whose row the one-year purge deleted is never given again. A second click on
 * a link that already verified the expert is single use in effect (FO-141 F7):
 * it answers `already`, shows no number and writes nothing. The token hash stays
 * on the row so the click can be told apart from an unknown link.
 */

export type VerifyResult =
  | { ok: true; founderNumber: number | null; locale: string }
  | { ok: false; error: 'expired' | 'invalid' | 'already'; locale: string };

const SHAPE = /^[0-9a-f]{64}$/;

export async function verifyExpertPreRegistration(
  rawToken: string | null,
  options: { now?: Date; db?: PrismaClient } = {}
): Promise<VerifyResult> {
  if (!rawToken || !SHAPE.test(rawToken)) return { ok: false, error: 'invalid', locale: 'tr' };

  const now = options.now ?? new Date();
  const db = options.db ?? systemDbClient();
  const tokenHash = hashSecretToken(rawToken);

  // FO-45: the table is RLS-on with the system_scope policy only, so the lookup runs in the 'public-intake' scope
  // (and the founder counter is written there). The row's own write goes through expert_prereg_verify (NG-392).
  return withSystemScopeOn(db, 'public-intake', 'expert-prereg.verify', async (tx): Promise<VerifyResult> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${EXPERT_PREREG_LOCK_KEY})`;

    const row = await tx.expertPreRegistration.findUnique({
      where: { verifyTokenHash: tokenHash },
      select: {
        id: true,
        locale: true,
        status: true,
        emailVerifiedAt: true,
        founderNumber: true,
        verifyTokenExpiresAt: true,
      },
    });
    if (!row || row.status === 'disabled') return { ok: false, error: 'invalid', locale: 'tr' };

    // Already verified (this link, or a row verified before FO-141): no number, no write.
    if (row.emailVerifiedAt) return { ok: false, error: 'already', locale: row.locale };

    if (!row.verifyTokenExpiresAt || row.verifyTokenExpiresAt <= now) {
      return { ok: false, error: 'expired', locale: row.locale };
    }

    const next = (await lastFounderNumberGiven(tx)) + 1;
    const founderNumber = next <= FOUNDER_SEAT_LIMIT ? next : null;
    if (founderNumber !== null) await recordFounderNumberGiven(tx, founderNumber);

    // NG-392: the write is the token's, not the row id's. Under 'public-intake' the table takes no
    // UPDATE (prisma/rls.sql); expert_prereg_verify hashes the raw token itself and touches only its row.
    // NG-398: the expiry and the verification time are the database's now(); the expiry check above
    // only picks the message, the database decides. The row was read pending and unexpired under the
    // lock, so 0 is a broken invariant: throwing rolls the founder counter back with it.
    const verified = await verifyByToken(tx, { rawToken, founderNumber });
    if (verified !== 1) throw new Error('expert_prereg_verify touched no row');
    return { ok: true, founderNumber, locale: row.locale };
  });
}
