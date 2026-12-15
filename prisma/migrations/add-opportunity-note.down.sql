-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- add-opportunity-note.down.sql — rollback for add-opportunity-note.sql (NG-455)
--
-- LOSSY: every note posted on a pipeline card after NG-455 is dropped. The first note of each
-- opportunity also lives in "Opportunity"."notes" (backfilled from it, or written there by
-- createOpportunity), so that text survives; every later note does not. Export first if they
-- must be kept:
--   \copy (SELECT "tenantId", "opportunityId", "authorUserId", "text", "createdAt" FROM "OpportunityNote") TO 'opportunity-note.csv' CSV HEADER
-- Roll the application code back in the same deploy (to before NG-455): the board page and
-- addOpportunityNote read and write this table, so the pipeline board fails on a table that is
-- gone until then.
--
-- Idempotent: DROP … IF EXISTS. The unique index on "Opportunity"("id", "tenantId") stays: the
-- schema owns it (@@unique([id, tenantId])) and other tables' foreign keys depend on it.
-- ─────────────────────────────────────────────────────────────────────────────

DROP TABLE IF EXISTS "OpportunityNote";
