-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- expert-prereg-read-only-purposes.down.sql — rollback for expert-prereg-read-only-purposes.sql (NG-407)
--
-- Restores the state before NG-407: 'platform-admin' and 'platform-aggregate' may write
-- ExpertPreRegistration again (the sec-gnd NG-398 K3-d gap). Roll prisma/rls.sql back in the same
-- deploy: the NG-407 rls.sql re-creates the three policies on the next `pnpm db:rls`. No row is
-- touched. Idempotent: DROP POLICY IF EXISTS; a missing table is skipped.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF to_regclass('public."ExpertPreRegistration"') IS NOT NULL THEN
    DROP POLICY IF EXISTS read_only_no_insert ON public."ExpertPreRegistration";
    DROP POLICY IF EXISTS read_only_no_update ON public."ExpertPreRegistration";
    DROP POLICY IF EXISTS read_only_no_delete ON public."ExpertPreRegistration";
  END IF;
END $$;
