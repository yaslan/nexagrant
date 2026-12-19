-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- Rollback of add-evidence-verified-by.sql (NG-588).
--
-- Deploy the code rollback FIRST: the verify action and the evidence screen read and write
-- these columns, so with them gone those paths fail.
--
-- DESTRUCTIVE for the verifier record only: who verified a document and when is dropped.
-- Evidence.status (the verification result itself) is untouched. Idempotent: IF EXISTS.

ALTER TABLE "Evidence" ALTER COLUMN "status" SET DEFAULT 'VALID';
ALTER TABLE "Evidence" DROP COLUMN IF EXISTS "verifiedAt";
ALTER TABLE "Evidence" DROP COLUMN IF EXISTS "verifiedBy";
