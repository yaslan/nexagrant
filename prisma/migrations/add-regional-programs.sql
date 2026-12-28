-- ─────────────────────────────────────────────────────────────────────────────
-- add-regional-programs.sql — NG-635 (Bölgesel programlar 1/4)
--
-- Purpose: the development agencies (kalkınma ajansları, 26) and their provinces (81) move
-- from the code (catalog.ts, a fixed OKA record) into the database.
--   RegionalProgram          one agency: names, abbreviation, TR Düzey 2 code, official
--                            destekler page, verification date, published flag.
--   RegionalProgramProvince  province -> agency. A province belongs to AT MOST ONE agency.
--
-- Rules enforced here (Prisma cannot express them, so they live in the migration):
--   * province UNIQUE: one agency per province (the concurrent-insert race is decided by the DB).
--   * published = true requires officialUrl AND lastVerifiedAt (CHECK): an unverified link is
--     never published.
--   * province spelling = TR_PROVINCES (CHECK, the same 81 spellings as the lead routes).
--   * nuts2Code shape TRxx / TRxy (CHECK).
--
-- RLS: system_scope only (same standing as ProvinceLeadRoute, ADR-0009 §7). Platform data:
-- no tenant reads the tables; only code inside withSystemScopeOn('platform-admin') reaches them.
--
-- Public read: the view "PublishedRegionalProgram" (bottom of this file). The anonymous scorecard
-- page must not open the platform-admin scope, so it gets its own read surface: published rows and
-- public columns only (no updatedBy, verificationNote, HTTP status, ids or timestamps of edits).
--
-- Additive + idempotent (IF NOT EXISTS, constraints/policies dropped and re-added by name).
-- Rollback: prisma/migrations/add-regional-programs.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS "RegionalProgram" (
    "id"                 TEXT NOT NULL,
    "agencyKey"          TEXT NOT NULL,
    "nameTr"             TEXT NOT NULL,
    "nameEn"             TEXT NOT NULL,
    "abbreviation"       TEXT,
    "nuts2Code"          TEXT NOT NULL,
    "officialUrl"        TEXT,
    "lastVerifiedAt"     TIMESTAMP(3),
    "verifiedHttpStatus" INTEGER,
    "verificationNote"   TEXT,
    "published"          BOOLEAN NOT NULL DEFAULT false,
    "updatedBy"          TEXT,
    "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RegionalProgram_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "RegionalProgramProvince" (
    "id"        TEXT NOT NULL,
    "province"  TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RegionalProgramProvince_pkey" PRIMARY KEY ("id")
);

-- Not every agency has a short name (Zafer, Karacadağ): NULL, never an invented one. The ALTER is for
-- a database where an earlier draft of this file created the column NOT NULL (CREATE TABLE IF NOT
-- EXISTS leaves an existing table as it is); it does nothing on a fresh one.
ALTER TABLE "RegionalProgram" ALTER COLUMN "abbreviation" DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "RegionalProgram_agencyKey_key" ON "RegionalProgram" ("agencyKey");
CREATE UNIQUE INDEX IF NOT EXISTS "RegionalProgram_nuts2Code_key" ON "RegionalProgram" ("nuts2Code");
CREATE UNIQUE INDEX IF NOT EXISTS "RegionalProgramProvince_province_key" ON "RegionalProgramProvince" ("province");
CREATE INDEX IF NOT EXISTS "RegionalProgramProvince_programId_idx" ON "RegionalProgramProvince" ("programId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RegionalProgramProvince_programId_fkey') THEN
    ALTER TABLE "RegionalProgramProvince" ADD CONSTRAINT "RegionalProgramProvince_programId_fkey"
      FOREIGN KEY ("programId") REFERENCES "RegionalProgram"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "RegionalProgram" DROP CONSTRAINT IF EXISTS "RegionalProgram_published_link_check";
ALTER TABLE "RegionalProgram" ADD CONSTRAINT "RegionalProgram_published_link_check" CHECK (
  "published" = false OR ("officialUrl" IS NOT NULL AND "lastVerifiedAt" IS NOT NULL)
);

ALTER TABLE "RegionalProgram" DROP CONSTRAINT IF EXISTS "RegionalProgram_nuts2Code_check";
ALTER TABLE "RegionalProgram" ADD CONSTRAINT "RegionalProgram_nuts2Code_check" CHECK ("nuts2Code" ~ '^TR[0-9A-Z]{2}$');

ALTER TABLE "RegionalProgramProvince" DROP CONSTRAINT IF EXISTS "RegionalProgramProvince_province_check";
ALTER TABLE "RegionalProgramProvince" ADD CONSTRAINT "RegionalProgramProvince_province_check" CHECK (
  "province" IN (
    'Adana', 'Adıyaman', 'Afyonkarahisar', 'Ağrı', 'Aksaray', 'Amasya',
    'Ankara', 'Antalya', 'Ardahan', 'Artvin', 'Aydın', 'Balıkesir',
    'Bartın', 'Batman', 'Bayburt', 'Bilecik', 'Bingöl', 'Bitlis',
    'Bolu', 'Burdur', 'Bursa', 'Çanakkale', 'Çankırı', 'Çorum',
    'Denizli', 'Diyarbakır', 'Düzce', 'Edirne', 'Elazığ', 'Erzincan',
    'Erzurum', 'Eskişehir', 'Gaziantep', 'Giresun', 'Gümüşhane', 'Hakkari',
    'Hatay', 'Iğdır', 'Isparta', 'İstanbul', 'İzmir', 'Kahramanmaraş',
    'Karabük', 'Karaman', 'Kars', 'Kastamonu', 'Kayseri', 'Kilis',
    'Kırıkkale', 'Kırklareli', 'Kırşehir', 'Kocaeli', 'Konya', 'Kütahya',
    'Malatya', 'Manisa', 'Mardin', 'Mersin', 'Muğla', 'Muş',
    'Nevşehir', 'Niğde', 'Ordu', 'Osmaniye', 'Rize', 'Sakarya',
    'Samsun', 'Şanlıurfa', 'Siirt', 'Sinop', 'Şırnak', 'Sivas',
    'Tekirdağ', 'Tokat', 'Trabzon', 'Tunceli', 'Uşak', 'Van',
    'Yalova', 'Yozgat', 'Zonguldak'
  )
);

-- RLS: system_scope only. Guarded like the other blocks: rls.sql (system_scope_open) may not
-- be applied yet on a fresh database; `pnpm db:rls` creates the same policies later.
DO $$
BEGIN
  IF to_regprocedure('public.system_scope_open(regclass)') IS NOT NULL THEN
    ALTER TABLE "RegionalProgram" ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS system_scope ON "RegionalProgram";
    CREATE POLICY system_scope ON "RegionalProgram"
      USING ((SELECT public.system_scope_open('"RegionalProgram"'::regclass)))
      WITH CHECK ((SELECT public.system_scope_open('"RegionalProgram"'::regclass)));
    ALTER TABLE "RegionalProgramProvince" ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS system_scope ON "RegionalProgramProvince";
    CREATE POLICY system_scope ON "RegionalProgramProvince"
      USING ((SELECT public.system_scope_open('"RegionalProgramProvince"'::regclass)))
      WITH CHECK ((SELECT public.system_scope_open('"RegionalProgramProvince"'::regclass)));
  ELSE
    RAISE NOTICE 'add-regional-programs: system_scope_open missing (rls.sql not yet applied); RLS left as it is';
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "RegionalProgram", "RegionalProgramProvince" TO fabrika_app;
  END IF;
END $$;

-- The public read surface. Owner-rights view: it reads the two tables as their owner, so its own
-- WHERE is the only filter a caller meets, and the database (not a select list in the code) keeps
-- unpublished rows and internal columns away. GROUP BY makes it non-updatable; fabrika_app holds
-- SELECT only (prisma/rls-app-role.sql step 3f repeats the REVOKE after its ALL TABLES grant).
-- DROP + CREATE, not OR REPLACE: a drifted view with an extra column cannot be narrowed by REPLACE.
DROP VIEW IF EXISTS public."PublishedRegionalProgram";
CREATE VIEW public."PublishedRegionalProgram" WITH (security_barrier = true) AS
  SELECT a."agencyKey",
         a."nameTr",
         a."nameEn",
         a."abbreviation",
         a."nuts2Code",
         a."officialUrl",
         a."lastVerifiedAt",
         coalesce(array_agg(p."province" ORDER BY p."province") FILTER (WHERE p."province" IS NOT NULL), ARRAY[]::text[]) AS "provinces"
    FROM public."RegionalProgram" a
    LEFT JOIN public."RegionalProgramProvince" p ON p."programId" = a."id"
   WHERE a."published"
   GROUP BY a."id";
COMMENT ON VIEW public."PublishedRegionalProgram" IS
  'NG-635: published development agencies for the public scorecard page. Public columns only (no updatedBy, verificationNote, verifiedHttpStatus or row ids). Not updatable. fabrika_app: SELECT only.';

DO $$
DECLARE r text;
BEGIN
  REVOKE ALL ON public."PublishedRegionalProgram" FROM PUBLIC;
  -- anon / authenticated exist on Supabase only; the app never reads as them.
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'fabrika_app'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON public."PublishedRegionalProgram" FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    GRANT SELECT ON public."PublishedRegionalProgram" TO fabrika_app;
  END IF;
END $$;
