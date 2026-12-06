-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- add-expert-assignment.down.sql — rollback for add-expert-assignment.sql (NG-61)
--
-- DESTRUCTIVE for this table and column: drops "ExpertAssignment" and
-- "TenantProfile"."expertEligibilityApprovalEnabled". It REFUSES to run while any
-- ExpertAssignment row exists (those rows are the record of who was seated and who decided a
-- call). Export first, then delete on purpose:
--   \copy (SELECT * FROM "ExpertAssignment") TO 'expert-assignment-backup.csv' CSV HEADER
--
-- Idempotent: IF EXISTS; a second run is a no-op. Run add-role-expert.down.sql after this one.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF to_regclass('public."ExpertAssignment"') IS NOT NULL
     AND EXISTS (SELECT 1 FROM "ExpertAssignment") THEN
    RAISE EXCEPTION 'ExpertAssignment rows exist; export and delete them before rolling back';
  END IF;
END $$;

-- The ON DELETE RESTRICT FK to the shared "Call" (CRW-NG D1) is dropped first, by name, so the
-- rollback says what it removes from Call's side; no Call row is touched.
ALTER TABLE IF EXISTS "ExpertAssignment" DROP CONSTRAINT IF EXISTS "ExpertAssignment_callId_fkey";
DROP TABLE IF EXISTS "ExpertAssignment";
ALTER TABLE "TenantProfile" DROP COLUMN IF EXISTS "expertEligibilityApprovalEnabled";
