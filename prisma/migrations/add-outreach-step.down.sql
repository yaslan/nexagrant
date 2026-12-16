-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- add-outreach-step.down.sql — rollback for add-outreach-step.sql (NG-53)
--
-- LOSSY: the follow-up calendars of seat invitations are dropped (which reminders were drafted,
-- which series were answered or ended without an answer). The seats themselves keep their status
-- and organisation, so no invitation is lost. Export first if the history must be kept:
--   \copy (SELECT "tenantId", "seatId", "seriesId", "day", "dueAt", "status", "outcome", "doneAt" FROM "OutreachStep") TO 'outreach-step.csv' CSV HEADER
-- Roll the application code back in the same deploy (to before NG-53): inviteSeatCandidate
-- writes this table, so every invite fails on a table that is gone until then.
--
-- Idempotent: DROP … IF EXISTS. The unique index on "ConsortiumSeat"("id", "tenantId") stays:
-- add-org-readiness-tables.sql owns it.
-- ─────────────────────────────────────────────────────────────────────────────

DROP TABLE IF EXISTS "OutreachStep";
DROP TYPE IF EXISTS "OutreachOutcome";
DROP TYPE IF EXISTS "OutreachStepStatus";
