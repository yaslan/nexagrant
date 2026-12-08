-- ─────────────────────────────────────────────────────────────────────────────
-- add-first-contact-purge.sql — NG-502 Ö-4 (NG-54 review, FirstContact retention)
--
-- FirstContact is append-only for fabrika_app (prisma/rls.sql REVOKEs UPDATE,
-- DELETE, TRUNCATE): a deleted row would reopen the cooldown for someone the
-- app had just written to. Nothing ever removed a row, so the table grew
-- without a limit. This function is the one place a row leaves, and it runs as
-- the OWNER (SECURITY DEFINER), so the app role keeps no DELETE grant.
--
-- The window is MAX_COOLDOWN_DAYS (src/lib/email/first-contact.ts, 365): no
-- cooldown setting reaches further back, so a row older than that cannot change
-- any answer. The function refuses any cutoff nearer than 365 days, so a caller
-- with a wrong clock or a wrong argument cannot delete a row still in a window.
-- It also refuses to run outside the `cross-tenant-job` system scope, the same
-- purpose as every other cross-tenant job (src/lib/system-scope.ts).
--
-- Returns the number of rows removed. Idempotent: a second run the same day
-- finds nothing older than the cutoff.
--
-- Grants: PUBLIC loses EXECUTE; fabrika_app gets it by name, guarded like the
-- other definer functions (rls.sql re-asserts the grant on every db:rls run).
-- Rollback: DROP FUNCTION public.first_contact_purge(timestamptz); the table is
-- unchanged.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.first_contact_purge(cutoff timestamptz)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  removed integer;
BEGIN
  IF current_setting('app.system_scope_purpose', true) IS DISTINCT FROM 'cross-tenant-job' THEN
    RAISE EXCEPTION 'first_contact_purge: needs the cross-tenant-job system scope' USING ERRCODE = '42501';
  END IF;
  -- 365 = MAX_COOLDOWN_DAYS in src/lib/email/first-contact.ts; change both together.
  IF cutoff IS NULL OR cutoff > now() - interval '365 days' THEN
    RAISE EXCEPTION 'first_contact_purge: cutoff must be at least 365 days in the past' USING ERRCODE = '22023';
  END IF;
  -- "sentAt" is TIMESTAMP(3) in UTC (Prisma's default for DateTime), so the cutoff is converted to UTC first.
  DELETE FROM public."FirstContact" WHERE "sentAt" < (cutoff AT TIME ZONE 'UTC');
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END
$fn$;

REVOKE ALL ON FUNCTION public.first_contact_purge(timestamptz) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.first_contact_purge(timestamptz) TO fabrika_app';
  END IF;
END $$;
