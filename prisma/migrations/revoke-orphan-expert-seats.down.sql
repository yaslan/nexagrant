-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- revoke-orphan-expert-seats.down.sql — rollback for revoke-orphan-expert-seats.sql (NG-449)
--
-- No-op. The cleanup only sets revokedAt on rows that had no EXPERT membership, and it does not
-- record which rows it touched. Restoring them would bring back seats that must stay closed (NG-439
-- O-1), so nothing is reverted. To undo a single row, an admin re-assigns the seat through the
-- Settings → Experts screen, which writes a new ExpertAssignment row.
--
-- Idempotent: nothing to run.
-- ─────────────────────────────────────────────────────────────────────────────

SELECT 1;
