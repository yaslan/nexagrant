-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- Rollback of add-systemalert-dedupe-key-index.sql (NG-551).
--
-- Not destructive: only the index goes, no row changes. recordAlert keeps working;
-- the dedupe-key lookup goes back to walking SystemAlert_createdAt_idx.
-- The index is not in schema.prisma, so `prisma db push` does not build it again.
-- CONCURRENTLY: SystemAlert writes go on while it drops. Idempotent: IF EXISTS.

DROP INDEX CONCURRENTLY IF EXISTS "SystemAlert_dedupeKey_open_idx";
