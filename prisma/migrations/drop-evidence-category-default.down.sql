-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- Rollback of drop-evidence-category-default.sql (NG-605). Puts the old default back; no row
-- changes. Revert prisma/schema.prisma and apply-order.txt in the same step. Idempotent.

ALTER TABLE "Evidence" ALTER COLUMN "category" SET DEFAULT 'certificate';
