-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- Rollback of add-addon-cancel-at.sql (NG-681).
--
-- Deploy the code rollback FIRST: the Prisma client of the new code selects both columns, so
-- with them gone every add-on read and every Stripe webhook fails.
--
-- LOSSY for the scheduled cancellation dates and the event times only. "endedAt" (what closes
-- access) and the idempotency keys are untouched. After a new roll-forward the next
-- subscription webhook writes the date again. Idempotent: IF EXISTS.

ALTER TABLE "StripeEventLog" DROP COLUMN IF EXISTS "eventCreatedAt";
ALTER TABLE "AddOn" DROP COLUMN IF EXISTS "cancelAt";
