-- ─────────────────────────────────────────────────────────────────────────────
-- add-evidence-verified-by.sql — NG-588 / TASK-MXUP3AZSAT3SM
--
-- Purpose: record who moved an Evidence row out of UNVERIFIED, and when.
--
--   verifiedBy   TEXT        the member's user id; NULL while the row is UNVERIFIED
--   verifiedAt   TIMESTAMP   when they verified or rejected it; NULL while UNVERIFIED
--
-- Written only by verifyEvidenceAction (evidence/actions.ts) from the document drawer:
-- VERIFY → status VALID, REJECT → REJECTED, both stamp the two columns; RESET → UNVERIFIED
-- and clears them (src/lib/evidence-verification.ts).
--
-- Existing rows: NOT backfilled. A status already set (VALID from the old column default)
-- keeps NULL here: nobody is on record as having checked it, and inventing a verifier would
-- be a claim nobody made (CLAUDE.md §7).
--
-- RLS: no new table. Evidence already carries the strict tenant_isolation policy
-- (prisma/rls.sql); the new columns are covered by it.
--
-- Additive and idempotent: ADD COLUMN IF NOT EXISTS. A second run, or a run after
-- `prisma db push`, changes nothing.
-- Rollback: prisma/migrations/add-evidence-verified-by.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "Evidence" ADD COLUMN IF NOT EXISTS "verifiedBy" TEXT;
ALTER TABLE "Evidence" ADD COLUMN IF NOT EXISTS "verifiedAt" TIMESTAMP(3);

-- NG-588 B-1: a new row starts UNVERIFIED. The old default VALID claimed a check nobody made.
-- Existing rows are not touched (see above); idempotent.
ALTER TABLE "Evidence" ALTER COLUMN "status" SET DEFAULT 'UNVERIFIED';
