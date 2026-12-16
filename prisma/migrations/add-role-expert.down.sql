-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- add-role-expert.down.sql — rollback for add-role-expert.sql (NG-61)
--
-- Postgres cannot drop one enum value, so the type is rebuilt without it. This REFUSES to run
-- while any Membership, Invitation or ApprovalRequest row carries EXPERT: silently turning such
-- a row into another role would grant or remove rights. Roll back add-expert-assignment.down.sql
-- first, then change or delete the EXPERT rows on purpose.
--
-- Idempotent: when EXPERT is already gone, this does nothing.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
             WHERE t.typname = 'Role' AND e.enumlabel = 'EXPERT') THEN
    IF EXISTS (SELECT 1 FROM "Membership" WHERE role::text = 'EXPERT')
       OR EXISTS (SELECT 1 FROM "Invitation" WHERE role::text = 'EXPERT')
       OR EXISTS (SELECT 1 FROM "ApprovalRequest" WHERE "requiredRole"::text = 'EXPERT') THEN
      RAISE EXCEPTION 'EXPERT rows exist in Membership, Invitation or ApprovalRequest; change or delete them before rolling back';
    END IF;
    ALTER TABLE "Membership"      ALTER COLUMN role DROP DEFAULT;
    ALTER TABLE "Invitation"      ALTER COLUMN role DROP DEFAULT;
    ALTER TABLE "ApprovalRequest" ALTER COLUMN "requiredRole" DROP DEFAULT;
    ALTER TYPE "Role" RENAME TO "Role_old";
    CREATE TYPE "Role" AS ENUM ('TENANT_OWNER','TENANT_ADMIN','PIPELINE_MANAGER','WRITER','MEMBER','GUEST_PARTNER');
    ALTER TABLE "Membership"      ALTER COLUMN role TYPE "Role" USING role::text::"Role";
    ALTER TABLE "Invitation"      ALTER COLUMN role TYPE "Role" USING role::text::"Role";
    ALTER TABLE "ApprovalRequest" ALTER COLUMN "requiredRole" TYPE "Role" USING "requiredRole"::text::"Role";
    ALTER TABLE "Membership"      ALTER COLUMN role SET DEFAULT 'MEMBER';
    ALTER TABLE "Invitation"      ALTER COLUMN role SET DEFAULT 'MEMBER';
    ALTER TABLE "ApprovalRequest" ALTER COLUMN "requiredRole" SET DEFAULT 'TENANT_ADMIN';
    DROP TYPE "Role_old";
  END IF;
END $$;
