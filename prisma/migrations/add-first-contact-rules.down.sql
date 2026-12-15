-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- add-first-contact-rules.down.sql — rollback for add-first-contact-rules.sql (NG-54)
--
-- DESTRUCTIVE: drops the platform-wide "do not write to me" list and the
-- first-message ledger. Every recorded block is lost: export ContactBlock first
-- (`\copy "ContactBlock" TO 'contact-block.csv' CSV HEADER`) and re-import it
-- after a re-apply, or people who asked not to be written to become reachable.
-- Revert src/lib/email/first-contact*.ts, src/lib/email/opt-out*.ts,
-- prisma/schema.prisma, prisma/rls.sql and scripts/rls-models.ts in the same step.
-- Idempotent: IF EXISTS throughout.
-- ─────────────────────────────────────────────────────────────────────────────

DROP TABLE IF EXISTS "FirstContact";
DROP TABLE IF EXISTS "ContactBlock";
DELETE FROM "PlatformSetting" WHERE "key" = 'first_contact_cooldown_days';
