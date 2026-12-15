-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- add-rate-limit-window-purge.down.sql — rollback for add-rate-limit-window-purge.sql (NG-556)
--
-- Drops the purge function only; RateLimitWindow and its rows stay. Revert the
-- rate-limit-window-cleanup job (src/lib/jobs/schedule.ts, tasks/index.ts) and
-- the function name in prisma/rls.sql in the same step, or the nightly job fails
-- with "function does not exist" and writes an error SystemAlert.
-- ─────────────────────────────────────────────────────────────────────────────

DROP FUNCTION IF EXISTS public.rate_limit_window_purge();
