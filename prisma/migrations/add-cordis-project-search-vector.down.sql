-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- Rollback of add-cordis-project-search-vector.sql (NG-50).
-- Lossless: the column is derived from title + objective, which stay.
-- GET /api/cordis/similar-projects reads "searchVector": deploy the code without
-- that route first, and drop `searchVector` and its @@index from schema.prisma in
-- the same deploy, or the next `prisma db push` recreates an unfilled column.
BEGIN;
DROP TRIGGER IF EXISTS "CordisProject_searchVector_trg" ON "CordisProject";
DROP FUNCTION IF EXISTS public.cordis_project_search_vector();
DROP INDEX IF EXISTS "CordisProject_searchVector_idx";
ALTER TABLE "CordisProject" DROP COLUMN IF EXISTS "searchVector";
COMMIT;
