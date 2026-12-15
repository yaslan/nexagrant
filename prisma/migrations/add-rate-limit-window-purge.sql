-- ─────────────────────────────────────────────────────────────────────────────
-- add-rate-limit-window-purge.sql — NG-556 Ö-1 (NG-543 review crw5)
--
-- RateLimitWindow rows were never deleted: the app role holds no DELETE (a
-- deleted row would reset a live window) and nothing else removed a row. So
-- "windowStartedAt" kept the last lift time of every address for good, under a
-- bucket that anyone holding EMAIL_OPTOUT_SECRET can recompute from a candidate
-- address (pseudonymous data). This function is the one place a row leaves. It
-- runs as the OWNER (SECURITY DEFINER), so fabrika_app still holds no DELETE.
--
-- What goes: rows whose window started more than 1 day ago. takeRateLimit
-- (src/lib/rate-limit-window.ts) refuses any windowMs above 1 day
-- (RATE_LIMIT_MAX_WINDOW_MS), so such a window has always ended: deleting it
-- cannot reset a limit, it only forgets a time nobody needs.
--
-- No argument: the cutoff comes from the database's own clock, in UTC like
-- "windowStartedAt" (written with clock_timestamp() AT TIME ZONE 'UTC'). No caller
-- can move it into live windows. No system scope either: the table has no tenant
-- and the call can only remove windows that are over, so a caller gains nothing
-- by running it early or often.
--
-- Called nightly by the rate-limit-window-cleanup job (src/lib/jobs/schedule.ts).
-- Returns the number of rows removed. Idempotent: a second run finds nothing
-- older than the cutoff. Running this file twice is safe (CREATE OR REPLACE,
-- guarded GRANT).
-- Grants: PUBLIC loses EXECUTE; fabrika_app gets it by name (prisma/rls.sql
-- re-asserts it on every db:rls run; rls:verify checks the catalogue).
-- Rollback: add-rate-limit-window-purge.down.sql (drops the function only).
-- ─────────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.rate_limit_window_purge()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  removed integer;
  -- 1 day = RATE_LIMIT_WINDOW_RETENTION_DAYS and RATE_LIMIT_MAX_WINDOW_MS in
  -- src/lib/rate-limit-window.ts; change them together.
  v_cutoff timestamp(3) := ((clock_timestamp() AT TIME ZONE 'UTC') - interval '1 day')::timestamp(3);
BEGIN
  DELETE FROM public."RateLimitWindow" WHERE "windowStartedAt" < v_cutoff;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END
$fn$;

REVOKE ALL ON FUNCTION public.rate_limit_window_purge() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.rate_limit_window_purge() TO fabrika_app';
  END IF;
END $$;
