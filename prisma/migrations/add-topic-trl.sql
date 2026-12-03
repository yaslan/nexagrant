-- ─────────────────────────────────────────────────────────────────────────────
-- add-topic-trl.sql — NG-46 (K-587827 = B)
--
-- Purpose: the TRL fit term of a call score needs the call's expected TRL, and no column
-- carried one (SEDIA's search payload maps none, src/lib/adapters/sedia.ts). One nullable
-- column on the shared Topic table:
--
--   trl   INTEGER NULL, CHECK 1..9   the topic's expected TRL; NULL = not known
--
-- Topic, not Call: one call groups topics with different TRL targets (a Horizon call holds
-- RIA and IA topics side by side), so the value belongs to the topic. The calls API reaches a
-- call's applicant types through Topic → Call as before.
--
-- Existing rows: every one gets NULL. Deliberate: no TRL is guessed. A NULL keeps the TRL fit
-- term neutral (src/lib/scoring/trl-fit.ts) and the UI says "unknown". Filled by hand for now;
-- the demo seed sets example values (prisma/seed-calls.ts).
--
-- RLS: no new table. Topic is SYSTEM_WIDE shared reference data (scripts/rls-models.ts,
-- docs/DATA_MODEL.md §1): readable by every tenant, written by the system. The new column is
-- covered by the table's existing setup; `pnpm rls:check` still runs over it.
--
-- Additive and idempotent: ADD COLUMN IF NOT EXISTS, the CHECK guarded by pg_constraint.
-- A second run changes nothing. Rollback: add-topic-trl.down.sql.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "Topic" ADD COLUMN IF NOT EXISTS "trl" INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Topic_trl_range_check') THEN
    ALTER TABLE "Topic"
      ADD CONSTRAINT "Topic_trl_range_check" CHECK ("trl" IS NULL OR "trl" BETWEEN 1 AND 9);
  END IF;
END $$;
