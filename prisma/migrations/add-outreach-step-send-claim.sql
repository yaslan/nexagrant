-- ─────────────────────────────────────────────────────────────────────────────
-- add-outreach-step-send-claim.sql — NG-577 / TASK-MXP6TVYOGGQ4B
--
-- Purpose: send outreach mail outside the tenant transaction. The sender commits a claim on one
-- step (status SENDING + a random token + the time), sends with no transaction open, then writes the
-- result. A result nobody can know (timeout, dropped connection, a worker that died) is
-- SEND_UNCONFIRMED: the step is not mailed again, a user settles it.
--
--   "sendClaimToken"  who holds (or last held) the claim; the result is written only by its holder
--   "sendClaimedAt"   when the claim was taken (UTC); older than 15 minutes = abandoned
--   "sendAcceptedAt"  when the mail server accepted the app's own mail (UTC); null on a step the
--                     user marked as sent
--
-- Additive: two enum values and three nullable columns without a default; no row is rewritten. No
-- personal data in them. The table's RLS policy and grants cover new columns. No index: the sweep
-- uses ("tenantId", "status", "dueAt").
--
-- Deploy order: this file first, then the new code in EVERY process, then (a separate task) a sender.
-- An older Prisma client cannot read the new enum values; nothing writes them until a sender is wired.
--
-- Idempotency: IF NOT EXISTS everywhere. The new enum values are not used in this file: Postgres
-- refuses a value added in the same transaction.
-- Rollback: prisma/migrations/add-outreach-step-send-claim.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TYPE "OutreachStepStatus" ADD VALUE IF NOT EXISTS 'SENDING';
ALTER TYPE "OutreachStepStatus" ADD VALUE IF NOT EXISTS 'SEND_UNCONFIRMED';

ALTER TABLE "OutreachStep" ADD COLUMN IF NOT EXISTS "sendClaimToken" TEXT;
ALTER TABLE "OutreachStep" ADD COLUMN IF NOT EXISTS "sendClaimedAt" TIMESTAMP(3);
ALTER TABLE "OutreachStep" ADD COLUMN IF NOT EXISTS "sendAcceptedAt" TIMESTAMP(3);
