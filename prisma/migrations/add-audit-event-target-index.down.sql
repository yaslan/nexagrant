-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- Rollback of add-audit-event-target-index.sql (NG-544).
--
-- Not destructive: only the index goes, no row changes. The opt-out lookups keep
-- working and go back to a sequential scan of AuditEvent.
-- Roll the schema back with it: while schema.prisma still has
-- @@index([target, createdAt]), the next `prisma db push` builds the index again,
-- and without CONCURRENTLY.
-- CONCURRENTLY: AuditEvent writes go on while it drops. Idempotent: IF EXISTS.

DROP INDEX CONCURRENTLY IF EXISTS "AuditEvent_target_createdAt_idx";
