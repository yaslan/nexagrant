-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- add-call-change-log.down.sql — rollback for add-call-change-log.sql (NG-48)
--
-- LOSSY: the call change history ("Topic"."changeLog") and the pending G0 re-approval flags are
-- dropped. The history cannot be rebuilt (RawFetch keeps the raw payloads, not the diff); export
-- it first if it must be kept:
--   \copy (SELECT "identifier", "changeLog" FROM "Topic" WHERE "changeLog" <> '[]'::jsonb) TO 'call-change-log.csv' CSV HEADER
-- Roll the application code back in the same deploy (to before NG-48).
--
-- Postgres cannot drop one enum value, so NotificationType is rebuilt without CALL_CHANGED. A
-- CALL_CHANGED notification is a derived notice (the change itself is in the export above), so
-- such rows in "Notification" and "NotificationEmailItem" are deleted first.
--
-- Idempotent: DROP … IF EXISTS; the enum rebuild runs only while the value exists.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
             WHERE t.typname = 'NotificationType' AND e.enumlabel = 'CALL_CHANGED') THEN
    DELETE FROM "Notification" WHERE "type"::text = 'CALL_CHANGED';
    DELETE FROM "NotificationEmailItem" WHERE "type"::text = 'CALL_CHANGED';
    ALTER TYPE "NotificationType" RENAME TO "NotificationType_old";
    CREATE TYPE "NotificationType" AS ENUM ('SAVED_SEARCH_MATCH', 'CREDIT_GRANTED', 'CREDIT_EXHAUSTED', 'EVIDENCE_EXPIRING');
    ALTER TABLE "Notification" ALTER COLUMN "type" TYPE "NotificationType" USING "type"::text::"NotificationType";
    ALTER TABLE "NotificationEmailItem" ALTER COLUMN "type" TYPE "NotificationType" USING "type"::text::"NotificationType";
    DROP TYPE "NotificationType_old";
  END IF;
END $$;

DROP INDEX IF EXISTS "Opportunity_tenantId_topicId_idx";
ALTER TABLE "Opportunity" DROP COLUMN IF EXISTS "g0ReapprovalChangeId";
ALTER TABLE "Opportunity" DROP COLUMN IF EXISTS "g0ReapprovalRequiredAt";
ALTER TABLE "Topic" DROP COLUMN IF EXISTS "changeLog";
