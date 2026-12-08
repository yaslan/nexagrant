-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- add-contact-log.down.sql — rollback for add-contact-log.sql (NG-56)
--
-- DESTRUCTIVE: drops ContactLog with its rows and the ContactChannel enum type. No other table
-- loses a row. LeadContact and Opportunity rows are untouched; their (id, tenantId) unique indexes
-- are NOT dropped (they are owned by add-org-readiness-tables.sql and add-m18-client-pipeline.sql).
-- Revert prisma/schema.prisma, prisma/rls.sql and apply-order.txt in the same step. Export first if
-- it matters:
--   \copy (SELECT * FROM "ContactLog") TO 'contact-log-backup.csv' CSV HEADER
--
-- Idempotent: IF EXISTS throughout, so a second run is a no-op.
-- ─────────────────────────────────────────────────────────────────────────────

DROP TABLE IF EXISTS "ContactLog";
DROP TYPE IF EXISTS "ContactChannel";
