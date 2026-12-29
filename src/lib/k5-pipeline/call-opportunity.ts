import type { TenantTx } from '@/lib/db';

/**
 * NG-658 — one live opportunity per call and workspace, for the "turn this call into an
 * opportunity" button on the call detail page.
 *
 * "Live" means not soft-deleted (`deletedAt` is set by archiving, src/lib/pipeline/archive.ts) and
 * not withdrawn (`status = WITHDRAWN`, src/lib/k5-pipeline/withdrawal.ts). Archived, deleted and
 * withdrawn rows never block a new one. Any other status counts as live (ACTIVE, SUBMITTED, FUNDED,
 * REJECTED, ABOVE_THRESHOLD).
 *
 * The match is on the canonical topic reference (`canonicalTopicRef`) and case-insensitive, so a
 * row written before the canonical spelling existed still matches (the readers already do this).
 *
 * Concurrency: two requests for the same call must not both see "no row" and both insert. There is
 * no row to `FOR UPDATE` yet, so the check takes a transaction-scoped advisory lock keyed on
 * workspace + canonical reference. The lock is released at commit, so the second request sees the
 * first one's row. Only the manual "new opportunity" form may add a second row for a call.
 */

/** Transaction-scoped lock on (workspace, canonical call reference). Call inside the write's transaction. */
export async function lockCallOpportunityRef(tx: TenantTx, workspaceId: string, canonicalRef: string): Promise<void> {
  const key = `opp-call:${workspaceId}:${canonicalRef.toLowerCase()}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

/**
 * The id of a live opportunity for this call in this workspace, or null. `canonicalRef` must be
 * canonical. `excludeId` leaves one opportunity out (a reactivation asks about the others).
 */
export async function findLiveCallOpportunityId(
  tx: TenantTx,
  input: { tenantId: string; workspaceId: string; canonicalRef: string; excludeId?: string },
): Promise<string | null> {
  const row = await tx.opportunity.findFirst({
    where: {
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      topicId: { equals: input.canonicalRef, mode: 'insensitive' },
      deletedAt: null,
      status: { not: 'WITHDRAWN' },
      ...(input.excludeId ? { id: { not: input.excludeId } } : {}),
    },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  });
  return row?.id ?? null;
}
