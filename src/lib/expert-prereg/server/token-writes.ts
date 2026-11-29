import type { Prisma } from '@prisma/client';

/**
 * NG-392 (sec-gnd B-2 on PR #465) — the three writes the public expert forms make on a pending
 * ExpertPreRegistration row. Under 'public-intake' the table is append-only (prisma/rls.sql, NG-243
 * block): no UPDATE or DELETE reaches a row there. These go through SECURITY DEFINER functions
 * (prisma/migrations/expert-prereg-token-writes.sql) that touch at most one pending row:
 *
 * - verify and rollback take the RAW token and hash it in the database: the row's
 *   verifyTokenHash, which the intake can read, is not enough;
 * - re-issue takes the row's id AND its e-mail, and moves only the link columns.
 *
 * Remaining risk (sec-gnd K1-1 on PR #468, accepted by the owner 2026-11-28): this code, not the
 * database, makes the token and sends the mail. Someone who can run SQL inside 'public-intake' can
 * read a pending row's id and e-mail, re-issue it with a token of their own, then verify or delete it
 * with that token. NG-392 closes arbitrary column writes in one statement, profile / consent changes
 * and any reach into verified or disabled rows, not that chain (tests/public-intake-append-only.live.test.ts
 * P3/P4 measure it as a known value).
 *
 * Each returns the rows it touched (0 or 1). Callers MUST run inside withSystemScopeOn(.., 'public-intake', ..):
 * the functions return 0 without a sealed 'public-intake' scope (sec-gnd K2-1), and the reads around them need it too.
 */

/** Prisma's DateTime column is timestamp(3) in UTC: pass it as UTC text, never as a zoned value. */
function utc(d: Date | null): string | null {
  return d ? d.toISOString().replace('T', ' ').replace('Z', '') : null;
}

function touched(rows: Array<{ n: number | bigint | null }>): number {
  return Number(rows[0]?.n ?? 0);
}

/**
 * Verifies the pending, unexpired row of `rawToken`. `founderNumber` must be null or the value the founder counter holds now.
 * NG-398: expiry and the verification time are the database's now(); no clock is passed.
 */
export async function verifyByToken(
  tx: Prisma.TransactionClient,
  args: { rawToken: string; founderNumber: number | null }
): Promise<number> {
  return touched(
    await tx.$queryRaw<Array<{ n: number }>>`
      SELECT public.expert_prereg_verify(${args.rawToken}, ${args.founderNumber}::integer) AS n`
  );
}

/**
 * The link a failed re-issue mail puts back (register.ts ReissueState). NG-398 K1 (sec-gnd on PR #482):
 * the link only. lastSubmittedAt and the mail counters stay as the re-issue wrote them, so a failed mail
 * uses up its cooldown and its place in the day quota, and a rollback cannot reset them.
 */
export interface LinkState {
  verifyTokenHash: string | null;
  verifyTokenExpiresAt: Date | null;
  ipHash: string | null;
}

/**
 * Re-issues the link of the pending row with this id AND e-mail. Only the link columns move.
 * NG-398 K2-2: the database computes the cooldown, the day window and the mail counter from its own clock;
 * it returns 0 when it refuses (cooldown, daily limit, or no pending row).
 */
export async function reissueLink(
  tx: Prisma.TransactionClient,
  args: { id: string; email: string; rawToken: string; expires: Date; ipHash: string | null }
): Promise<number> {
  return touched(
    await tx.$queryRaw<Array<{ n: number }>>`
      SELECT public.expert_prereg_reissue(
        ${args.id}, ${args.email}, ${args.rawToken}, ${utc(args.expires)}::timestamp(3), ${args.ipHash}::text) AS n`
  );
}

/**
 * Undoes this request's write after its mail failed: deletes the new row (`previous` null) or puts
 * the re-issued row's link (hash, expiry, IP hash) back. Only the pending row with this id whose link is `rawToken`.
 */
export async function rollbackByToken(
  tx: Prisma.TransactionClient,
  args: { id: string; rawToken: string; previous: LinkState | null }
): Promise<number> {
  // Exactly the three keys the function reads; nothing else of the row travels.
  const previous =
    args.previous === null
      ? null
      : JSON.stringify({
          verifyTokenHash: args.previous.verifyTokenHash,
          verifyTokenExpiresAt: args.previous.verifyTokenExpiresAt,
          ipHash: args.previous.ipHash,
        });
  return touched(
    await tx.$queryRaw<Array<{ n: number }>>`
      SELECT public.expert_prereg_rollback(${args.id}, ${args.rawToken}, ${previous}::jsonb) AS n`
  );
}
