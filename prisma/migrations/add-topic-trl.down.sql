-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- Rollback of add-topic-trl.sql (NG-46).
--
-- Deploy the code rollback FIRST: the calls API, the calls page and the demo seed read or
-- write "Topic"."trl", so with the column gone those paths fail. Revert prisma/schema.prisma
-- and apply-order.txt in the same step.
--
-- DESTRUCTIVE for this column only: every hand-entered topic TRL is dropped. No row is
-- deleted. Export first if the values matter, e.g.:
--   \copy (SELECT identifier, trl FROM "Topic" WHERE trl IS NOT NULL) TO 'topic-trl-backup.csv' CSV HEADER
--
-- Re-applying add-topic-trl.sql after this brings the column back empty: the demo seed's TRL
-- values (prisma/seed-calls.ts) are NULL too until `pnpm db:seed` runs again.
--
-- Idempotent: IF EXISTS, a second run is a no-op.

ALTER TABLE "Topic" DROP CONSTRAINT IF EXISTS "Topic_trl_range_check";
ALTER TABLE "Topic" DROP COLUMN IF EXISTS "trl";
