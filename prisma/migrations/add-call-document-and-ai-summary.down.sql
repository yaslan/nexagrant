-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- add-call-document-and-ai-summary.down.sql — rollback for add-call-document-and-ai-summary.sql (NG-47)
--
-- DESTRUCTIVE: drops both tables with their rows (the archived document list and every
-- tenant's draft AI summaries; the summaries can be regenerated, at a credit each). Revert
-- prisma/schema.prisma, prisma/rls.sql, scripts/rls-models.ts and src/lib/calls/* in the
-- same step, or the call detail API fails on its first query.
-- ─────────────────────────────────────────────────────────────────────────────

DROP TABLE IF EXISTS "CallAiSummary";
DROP TABLE IF EXISTS "CallDocument";
