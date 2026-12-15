-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- Rollback of add-consortium-seat-nda-withdrawal.sql (NG-390).
--
-- Deploy the code rollback FIRST: the G1 gate, the NDA and withdrawal actions and the consortium
-- screen read and write these columns, so with them gone those paths fail.
--
-- DESTRUCTIVE for the NDA and withdrawal records only: the seven columns are dropped with their data
-- (copy them out first if they are to be kept). Seats, their status and members are untouched.
--
-- Postgres cannot drop one enum value, so SeatStatus is rebuilt without WITHDRAWN. A seat in that
-- status would lose its state, so this REFUSES to run while any exist. Idempotent: IF EXISTS, and the
-- rebuild only runs while the value is there.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
             WHERE t.typname = 'SeatStatus' AND e.enumlabel = 'WITHDRAWN') THEN
    IF EXISTS (SELECT 1 FROM "ConsortiumSeat" WHERE "status"::text = 'WITHDRAWN') THEN
      RAISE EXCEPTION 'ConsortiumSeat rows with status WITHDRAWN exist; move them to OPEN before rolling back';
    END IF;
    ALTER TABLE "ConsortiumSeat" ALTER COLUMN "status" DROP DEFAULT;
    ALTER TYPE "SeatStatus" RENAME TO "SeatStatus_old";
    CREATE TYPE "SeatStatus" AS ENUM ('OPEN', 'CANDIDATE', 'INVITED', 'CONFIRMED', 'DECLINED');
    ALTER TABLE "ConsortiumSeat" ALTER COLUMN "status" TYPE "SeatStatus" USING "status"::text::"SeatStatus";
    ALTER TABLE "ConsortiumSeat" ALTER COLUMN "status" SET DEFAULT 'OPEN';
    DROP TYPE "SeatStatus_old";
  END IF;
END $$;

ALTER TABLE "ConsortiumSeat" DROP CONSTRAINT IF EXISTS "ConsortiumSeat_withdrawnById_fkey";
ALTER TABLE "ConsortiumSeat" DROP CONSTRAINT IF EXISTS "ConsortiumSeat_ndaSignedById_fkey";
DROP INDEX IF EXISTS "ConsortiumSeat_withdrawnById_idx";
DROP INDEX IF EXISTS "ConsortiumSeat_ndaSignedById_idx";
ALTER TABLE "ConsortiumSeat" DROP COLUMN IF EXISTS "withdrawnPartnerOrgId";
ALTER TABLE "ConsortiumSeat" DROP COLUMN IF EXISTS "withdrawnOrganizationId";
ALTER TABLE "ConsortiumSeat" DROP COLUMN IF EXISTS "withdrawnById";
ALTER TABLE "ConsortiumSeat" DROP COLUMN IF EXISTS "withdrawalReason";
ALTER TABLE "ConsortiumSeat" DROP COLUMN IF EXISTS "withdrawnAt";
ALTER TABLE "ConsortiumSeat" DROP COLUMN IF EXISTS "ndaSignedById";
ALTER TABLE "ConsortiumSeat" DROP COLUMN IF EXISTS "ndaSignedAt";
