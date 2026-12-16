-- ─────────────────────────────────────────────────────────────────────────────
-- add-cordis-project-search-vector.sql — NG-50 (BE-16, similar funded projects)
--
-- Purpose: GET /api/cordis/similar-projects ranks CORDIS projects by keyword
-- overlap with a call topic (src/lib/k2-cordis/similar-projects.ts). Recomputing
-- to_tsvector over title + objective for every matching row took ~9 s on 24,705
-- projects; a stored tsvector with a GIN index answers in well under a second.
--
--   "CordisProject"."searchVector"          tsvector, kept by a trigger
--   cordis_project_search_vector()          BEFORE INSERT OR UPDATE OF title, objective
--   "CordisProject_searchVector_idx"        GIN — declared in schema.prisma (@@index type: Gin)
--
-- Why a trigger, not GENERATED ALWAYS ... STORED: Prisma 7 `db push` reads the
-- generation expression as a default and tries to drop it, which Postgres refuses,
-- so `pnpm db:setup` could not run twice. schema.prisma declares the column
-- (Unsupported("tsvector")?) and the index, so db push creates and keeps both;
-- this file adds what Prisma cannot describe: the trigger and the backfill.
-- No importer writes the column; the trigger fills it on every insert and upsert.
--
-- RLS: no change. CordisProject is global reference data (SYSTEM_WIDE in
-- scripts/rls-models.ts), no tenantId.
--
-- Idempotent: ADD COLUMN / CREATE INDEX IF NOT EXISTS, CREATE OR REPLACE FUNCTION, REVOKE,
-- DROP TRIGGER IF EXISTS + CREATE TRIGGER, backfill only rows still NULL.
-- A second run changes no row.
-- Rollback: prisma/migrations/add-cordis-project-search-vector.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

ALTER TABLE "CordisProject" ADD COLUMN IF NOT EXISTS "searchVector" tsvector;

CREATE OR REPLACE FUNCTION public.cordis_project_search_vector() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW."searchVector" := to_tsvector('english', coalesce(NEW."title", '') || ' ' || coalesce(NEW."objective", ''));
  RETURN NEW;
END $$;

-- A trigger function is never called directly. Supabase's default privileges grant
-- EXECUTE on every new function to anon and authenticated, and REVOKE ... FROM PUBLIC
-- does not touch those grants (NG-213 D-3), so both are closed here.
REVOKE ALL ON FUNCTION public.cordis_project_search_vector() FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.cordis_project_search_vector() FROM %I', r);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS "CordisProject_searchVector_trg" ON "CordisProject";
CREATE TRIGGER "CordisProject_searchVector_trg"
  BEFORE INSERT OR UPDATE OF "title", "objective" ON "CordisProject"
  FOR EACH ROW EXECUTE FUNCTION public.cordis_project_search_vector();

-- Rows imported before this file. The UPDATE fires the trigger (it names "title").
UPDATE "CordisProject" SET "title" = "title" WHERE "searchVector" IS NULL;

CREATE INDEX IF NOT EXISTS "CordisProject_searchVector_idx" ON "CordisProject" USING GIN ("searchVector");

COMMIT;
