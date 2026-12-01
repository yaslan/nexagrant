-- ─────────────────────────────────────────────────────────────────────────────
-- add-call-change-log.sql — NG-48 / TASK-MW2STJXLJGDI2 (BE-07, spec §17.3)
--
-- Purpose: when the call sync (K1, TR agencies) changes a topic, the change is recorded on the
-- topic and every opportunity linked to it is sent back to G0 re-approval with a notification.
--   • "Topic"."changeLog" (JSONB, NOT NULL, default '[]'): the change history of the call, newest
--     last, capped by the writer (src/lib/calls/call-changes.ts). Each entry carries its UTC
--     instant AND its zone ("tz"), which the call detail page shows (PR #483 CallChangeEntry).
--   • "Opportunity"."g0ReapprovalRequiredAt" (TIMESTAMP(3), NULL) and "g0ReapprovalChangeId"
--     (TEXT, NULL): the G0 decision waits for re-approval. NULL = nothing pending.
--   • Index ("tenantId", "topicId") on "Opportunity": the fan-out looks linked opportunities up
--     by topic inside each tenant.
--   • NotificationType gets 'CALL_CHANGED' (spec §13 event "çağrı değişikliği").
--
-- No new table, no foreign key: "Opportunity"."topicId" holds a Topic.id OR a portal identifier
-- (src/lib/scoring/g0-compute.ts), so a FK to "Topic"."id" would reject existing rows.
--
-- Additive: nullable columns, a column with a default, an index, an enum value. No existing row
-- is changed beyond the new defaults (every topic gets '[]', every opportunity NULL).
-- RLS: untouched. "Topic" stays SYSTEM_WIDE shared reference data; "Opportunity" keeps its
-- tenant_isolation policy; RLS is per row, so new columns need nothing.
-- Idempotent: ADD COLUMN IF NOT EXISTS, CREATE INDEX IF NOT EXISTS, ADD VALUE IF NOT EXISTS. The
-- new enum value is not used in this file. A second run, or a run after `prisma db push`,
-- changes nothing.
-- Rollback: add-call-change-log.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CALL_CHANGED';

ALTER TABLE "Topic" ADD COLUMN IF NOT EXISTS "changeLog" JSONB NOT NULL DEFAULT '[]';

ALTER TABLE "Opportunity" ADD COLUMN IF NOT EXISTS "g0ReapprovalRequiredAt" TIMESTAMP(3);
ALTER TABLE "Opportunity" ADD COLUMN IF NOT EXISTS "g0ReapprovalChangeId" TEXT;

CREATE INDEX IF NOT EXISTS "Opportunity_tenantId_topicId_idx" ON "Opportunity"("tenantId", "topicId");
