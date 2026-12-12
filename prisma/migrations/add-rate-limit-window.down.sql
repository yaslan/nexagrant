-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- add-rate-limit-window.down.sql — rollback for add-rate-limit-window.sql (NG-543)
--
-- DESTRUCTIVE: drops the table with its open windows (every limit starts again).
-- Revert src/lib/rate-limit-window.ts, src/app/api/email/resubscribe/route.ts,
-- prisma/schema.prisma, prisma/rls.sql, prisma/rls-app-role.sql and
-- scripts/rls-models.ts in the same step, or the lift POST answers 500.
-- ─────────────────────────────────────────────────────────────────────────────

DROP TABLE IF EXISTS "RateLimitWindow";
