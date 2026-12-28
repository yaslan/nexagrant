-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- add-call-fit-check.down.sql — rollback for add-call-fit-check.sql (NG-629)
--
-- Lossy: drops the record of the checks used this month, so every tenant starts again with a full
-- allowance after a re-apply. Roll the application code back in the same deploy, or the M0 routes
-- fail on a table that is gone.
-- Idempotent: DROP TABLE IF EXISTS.
-- ─────────────────────────────────────────────────────────────────────────────

DROP TABLE IF EXISTS "CallFitCheck";
