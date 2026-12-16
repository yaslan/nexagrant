-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- Rollback of add-evidence-org-type.sql (NG-468).
--
-- Deploy the code rollback FIRST: the evidence upload actions, the org type action and the
-- evidence screen read and write these columns, so with them gone those paths fail.
--
-- DESTRUCTIVE for the organisation type only: the two columns are dropped with the values users
-- chose or CORDIS supplied. The documents themselves are untouched. "OrgType" is NOT dropped:
-- Tenant.orgType uses it. Idempotent: IF EXISTS.

ALTER TABLE "Evidence" DROP CONSTRAINT IF EXISTS "Evidence_orgType_source_pair";
ALTER TABLE "Evidence" DROP COLUMN IF EXISTS "orgTypeSource";
ALTER TABLE "Evidence" DROP COLUMN IF EXISTS "orgType";
DROP TYPE IF EXISTS "EvidenceOrgTypeSource";
