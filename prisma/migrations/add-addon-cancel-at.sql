-- ─────────────────────────────────────────────────────────────────────────────
-- add-addon-cancel-at.sql — NG-681 / TASK-MYA2MWE0Y1HB8
--
-- Purpose: record that a subscription is set to be cancelled, and when.
--
--   AddOn.cancelAt                 the scheduled end of the subscription the add-on is on;
--                                  NULL = no cancellation scheduled. Information only: access
--                                  is closed by "endedAt", never by this column.
--   StripeEventLog.eventCreatedAt  Stripe's event.created. Stripe does not deliver in order;
--                                  an event older than one already processed must not write
--                                  its outdated cancellation date.
--
-- Existing rows: NOT backfilled. NULL means "not known"; the next subscription webhook writes it.
--
-- RLS: no new table. Both tables already carry tenant_isolation (prisma/rls.sql).
--
-- Additive and idempotent: ADD COLUMN IF NOT EXISTS. Run BEFORE the code that uses the columns.
-- Rollback: prisma/migrations/add-addon-cancel-at.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "AddOn" ADD COLUMN IF NOT EXISTS "cancelAt" TIMESTAMP(3);
ALTER TABLE "StripeEventLog" ADD COLUMN IF NOT EXISTS "eventCreatedAt" TIMESTAMP(3);
