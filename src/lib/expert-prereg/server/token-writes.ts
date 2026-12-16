import type { Prisma } from '@prisma/client';

/**
 * NG-392 (sec-gnd B-2 on PR #465) — the writes the public expert forms make on a pending
 * ExpertPreRegistration row. Under 'public-intake' the table is append-only (prisma/rls.sql, NG-243
 * block): no UPDATE or DELETE reaches a row there. These go through SECURITY DEFINER functions
 * (prisma/migrations/expert-prereg-token-writes.sql) that touch at most one pending row:
 *
 * - verify and rollback take the RAW token and hash it in the database: the row's
 *   verifyTokenHash, which the intake can read, is not enough;
 * - re-issue takes the row's id AND its e-mail, and moves only the link columns;
 * - settle (NG-407) takes the RAW token and clears the former link a re-issue kept, once its mail went out.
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
 * Re-issues the link of the pending row with this id AND e-mail. Only the link columns move; the link
 * it replaces (hash, expiry, IP hash) is kept on the same row in the …Prev columns (NG-398 K2-1), the
 * only thing a rollback can put back.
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
 * Undoes this request's write after its mail failed. Only the pending row with this id whose link is `rawToken`.
 * - `restore: false` (a new row): the row is deleted.
 * - `restore: true` (a re-issue): the database puts back the link the re-issue replaced, from the row's own
 *   …Prev columns. NG-398 K2-1 (sec-gnd 2nd re-verify on PR #482): no link value travels from here, so a
 *   caller cannot write a hash or an expiry of its own. The database restores only while the current link
 *   is unexpired, never to a later expiry than the current one, once per re-issue (it clears the …Prev
 *   columns), and returns 0 when no former link is stored. lastSubmittedAt and the mail counters stay as
 *   the re-issue wrote them (K1), so a failed mail uses up its cooldown and its place in the day quota.
 */
export async function rollbackByToken(
  tx: Prisma.TransactionClient,
  args: { id: string; rawToken: string; restore: boolean }
): Promise<number> {
  return touched(
    await tx.$queryRaw<Array<{ n: number }>>`
      SELECT public.expert_prereg_rollback(${args.id}, ${args.rawToken}, ${args.restore}::boolean) AS n`
  );
}

/**
 * NG-407 (sec-gnd NG-398 K3-b): the re-issue's mail went out, so the former link it kept in the …Prev
 * columns is no longer needed. Clears them on the pending row with this id whose link is `rawToken`;
 * writes nothing else. Without this, the current link's holder could bring the former link back with a
 * rollback; the database also limits a restore to 10 minutes after the re-issue, for a process that dies
 * before it gets here. Returns 0 when nothing was stored.
 */
export async function settleByToken(tx: Prisma.TransactionClient, args: { id: string; rawToken: string }): Promise<number> {
  return touched(
    await tx.$queryRaw<Array<{ n: number }>>`
      SELECT public.expert_prereg_settle(${args.id}, ${args.rawToken}) AS n`
  );
}
