-- ─────────────────────────────────────────────────────────────────────────────
-- drop-evidence-category-default.sql — NG-605 / TASK-MXWD6L75A16HO
--
-- Purpose: an INSERT that names no category fails instead of silently storing 'certificate',
-- which is not one of CAT-01..CAT-08 (NG-589 closed the same gap in the upload paths).
-- The column stays NOT NULL, so the missing value is refused with 23502.
--
-- Existing rows are not touched. The reader (evidenceCategoryOf, src/lib/evidence-verification.ts)
-- still resolves a leftover 'certificate' row through its kind.
--
-- Idempotent: DROP DEFAULT on a column without a default is a no-op, so a second run, or a run
-- after `prisma db push`, changes nothing. Catalog change only: no table rewrite.
-- Rollback: prisma/migrations/drop-evidence-category-default.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "Evidence" ALTER COLUMN "category" DROP DEFAULT;
