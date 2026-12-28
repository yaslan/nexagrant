-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- Rollback of add-regional-programs.sql (NG-635). Refuses while the agency table or the province
-- mapping holds rows: dropping them would erase which agency owns which province and the admin's
-- verified links. Export and delete them first.
DO $$
BEGIN
  IF to_regclass('public."RegionalProgramProvince"') IS NOT NULL
     AND EXISTS (SELECT 1 FROM "RegionalProgramProvince") THEN
    RAISE EXCEPTION 'RegionalProgramProvince has rows; export and delete them first';
  END IF;
  IF to_regclass('public."RegionalProgram"') IS NOT NULL
     AND EXISTS (SELECT 1 FROM "RegionalProgram") THEN
    RAISE EXCEPTION 'RegionalProgram has rows; export and delete them first';
  END IF;
END $$;

-- The view reads both tables, so it goes first.
DROP VIEW IF EXISTS public."PublishedRegionalProgram";
DROP TABLE IF EXISTS "RegionalProgramProvince";
DROP TABLE IF EXISTS "RegionalProgram";
