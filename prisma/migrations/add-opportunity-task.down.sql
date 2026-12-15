-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- add-opportunity-task.down.sql — rollback for add-opportunity-task.sql (NG-464)
--
-- LOSSY: every task created on a pipeline card is dropped. Export first if they must be kept:
--   \copy (SELECT "tenantId", "opportunityId", "title", "assigneeUserId", "dueAt", "dueTz", "status", "doneAt", "createdByUserId", "createdAt" FROM "OpportunityTask") TO 'opportunity-task.csv' CSV HEADER
-- Roll the application code back in the same deploy (to before NG-464): the opportunity detail
-- page reads this table, so it fails on a table that is gone until then.
--
-- Idempotent: DROP … IF EXISTS. The unique index on "Opportunity"("id", "tenantId") stays: the
-- schema owns it (@@unique([id, tenantId])) and other tables' foreign keys depend on it.
-- ─────────────────────────────────────────────────────────────────────────────

DROP TABLE IF EXISTS "OpportunityTask";
DROP TYPE IF EXISTS "OpportunityTaskStatus";
