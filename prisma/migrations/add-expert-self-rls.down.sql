-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- add-expert-self-rls.down.sql — rollback for add-expert-self-rls.sql (NG-432)
--
-- Drops the three RESTRICTIVE expert_self policies. Not destructive: no row, column or table is
-- touched. After it an EXPERT is narrowed by the application checks alone (isAssigned,
-- passesExpertOpportunityGate), exactly as in S1. withTenantOn may keep setting app.user_id: with
-- no policy reading it, the setting does nothing.
-- Remove the same block from prisma/rls.sql in the same change, or the next `pnpm db:rls` puts the
-- policies back.
--
-- Idempotent: IF EXISTS; a second run is a no-op.
-- ─────────────────────────────────────────────────────────────────────────────

DROP POLICY IF EXISTS expert_self ON public."ExpertAssignment";
DROP POLICY IF EXISTS expert_self ON public."Opportunity";
DROP POLICY IF EXISTS expert_self ON public."Proposal";
