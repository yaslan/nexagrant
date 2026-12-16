-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- Rollback of add-outreach-step-send-claim.sql (NG-577).
--
-- Deploy the code rollback FIRST: the m8-outreach-steps job and the consortium screen read and write
-- these columns, so with them gone those paths fail.
--
-- DESTRUCTIVE for the three columns only: afterwards a step the app mailed looks like one the user
-- marked as sent (the AuditEvent rows `outreach.step.auto_sent` still tell them apart).
--
-- Postgres cannot drop an enum value, so OutreachStepStatus is rebuilt without the two. A step in
-- either status would lose its state (was it mailed or not), so this REFUSES to run while any exist.
-- Idempotent: IF EXISTS, and the rebuild only runs while a value is there.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
             WHERE t.typname = 'OutreachStepStatus' AND e.enumlabel IN ('SENDING', 'SEND_UNCONFIRMED')) THEN
    IF EXISTS (SELECT 1 FROM "OutreachStep" WHERE "status"::text IN ('SENDING', 'SEND_UNCONFIRMED')) THEN
      RAISE EXCEPTION 'OutreachStep rows with status SENDING or SEND_UNCONFIRMED exist; settle them to SENT or DRAFTED before rolling back';
    END IF;
    ALTER TABLE "OutreachStep" ALTER COLUMN "status" DROP DEFAULT;
    ALTER TYPE "OutreachStepStatus" RENAME TO "OutreachStepStatus_old";
    CREATE TYPE "OutreachStepStatus" AS ENUM ('PENDING', 'DRAFTED', 'SENT', 'CANCELLED', 'DONE');
    ALTER TABLE "OutreachStep" ALTER COLUMN "status" TYPE "OutreachStepStatus" USING "status"::text::"OutreachStepStatus";
    ALTER TABLE "OutreachStep" ALTER COLUMN "status" SET DEFAULT 'PENDING';
    DROP TYPE "OutreachStepStatus_old";
  END IF;
END $$;

ALTER TABLE "OutreachStep" DROP COLUMN IF EXISTS "sendAcceptedAt";
ALTER TABLE "OutreachStep" DROP COLUMN IF EXISTS "sendClaimedAt";
ALTER TABLE "OutreachStep" DROP COLUMN IF EXISTS "sendClaimToken";
