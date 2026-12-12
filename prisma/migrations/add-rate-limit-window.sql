-- ─────────────────────────────────────────────────────────────────────────────
-- add-rate-limit-window.sql — NG-543 (follow-up of NG-502, crw5 D-4)
--
-- Purpose: a request limit that every app process shares. The lift POST of an
-- e-mail opt-out (src/app/api/email/resubscribe/route.ts) counted its 20 a minute
-- in process memory (ReportLimiter): N instances allowed N × 20, and a restart
-- reset the count. This table holds one fixed window per bucket instead, so every
-- process adds to the same number and a restart forgets nothing.
--
-- Shape: global like PicLookupBudget: no tenantId, no policy, SYSTEM_WIDE in
-- scripts/rls-models.ts, RLS DISABLEd right after CREATE (Supabase ensure_rls;
-- CHECK 4c). Policy-less on purpose: a row is a SHA-256 of the caller's bucket
-- name (never the bucket name itself, never an address or an IP), a window start
-- and a count. No tenant data and nothing a reader can turn back into a person.
--
-- Written only by src/lib/rate-limit-window.ts, in one atomic upsert on the
-- database clock:
--   INSERT … ON CONFLICT ("bucket") DO UPDATE SET count = 1 | count + 1 … RETURNING count
-- Rows stay (one per bucket); the app role cannot DELETE them, since a deleted
-- row would reset a window.
--
-- Idempotent: IF NOT EXISTS, DISABLE RLS, guarded GRANT/REVOKE. Running it twice
-- is safe.
-- Rollback: add-rate-limit-window.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS "RateLimitWindow" (
  "bucket"          TEXT NOT NULL,
  "windowStartedAt" TIMESTAMP(3) NOT NULL,
  "count"           INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "RateLimitWindow_pkey" PRIMARY KEY ("bucket")
);
ALTER TABLE "RateLimitWindow" DISABLE ROW LEVEL SECURITY;  -- policy-less by design (rls-models.ts SYSTEM_WIDE)

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    GRANT SELECT, INSERT, UPDATE ON "RateLimitWindow" TO fabrika_app;
    -- Default privileges hand DELETE at CREATE TABLE; a deleted row would reset a window.
    REVOKE DELETE, TRUNCATE ON "RateLimitWindow" FROM fabrika_app;
  END IF;
END $$;
