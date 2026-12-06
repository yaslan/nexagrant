-- ─────────────────────────────────────────────────────────────────────────────
-- revoke-orphan-expert-seats.sql — NG-449 (NG-439 O-1), one-time cleanup.
--
-- Before NG-449 removing a member deleted the Membership row and left that person's live
-- ExpertAssignment rows untouched. Their revokedAt stayed NULL, so a later re-invite as EXPERT
-- brought the old seats back without any new assignment. This closes those sleeping seats.
--
-- Rule: a live row (revokedAt IS NULL) whose (tenantId, userId) has NO EXPERT membership right now
-- gets revokedAt = now(). revokedById stays NULL: the row was closed by this cleanup, not by an
-- admin. Rows held by a current EXPERT member are not touched, and no row is deleted.
--
-- Idempotent: a second run matches nothing, because the rows it would touch now have revokedAt set.
-- Runs in db-setup / apply-migrations (apply-order.txt). On production follow
-- docs/RELEASE_CHECKLIST.md §3.1, never `prisma migrate`.
-- ─────────────────────────────────────────────────────────────────────────────

UPDATE "ExpertAssignment" ea
SET "revokedAt" = now()
WHERE ea."revokedAt" IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM "Membership" m
    WHERE m."tenantId" = ea."tenantId"
      AND m."userId" = ea."userId"
      AND m."role" = 'EXPERT'
  );
