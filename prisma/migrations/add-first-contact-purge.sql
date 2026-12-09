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
-- any answer. The function takes NO argument and computes its cutoff from its own
-- now() (NG-502 Ö-2): the caller's clock cannot move the cutoff, and there is no
-- "nearer than 365 days" to get wrong.
--
-- Scope (NG-502 Ö-1): the function requires the same proof every other sealed
-- door requires (expert_prereg_verify, sec-gnd K2-1): app.system_scope = 'on',
-- the purpose is 'cross-tenant-job', and system_scope_sealed() confirms the seal
-- was issued for that purpose. app.system_scope_purpose alone is a USERSET GUC any
-- session can SET, so it is not enough by itself.
--
-- Returns the number of rows removed. Idempotent: a second run the same day
-- finds nothing older than the cutoff.
--
-- Grants: PUBLIC loses EXECUTE; fabrika_app gets it by name, guarded like the
-- other definer functions (rls.sql re-asserts the grant on every db:rls run).
-- Rollback: DROP FUNCTION public.first_contact_purge(); the table is unchanged.
-- ─────────────────────────────────────────────────────────────────────────────

-- The one-argument form (timestamptz cutoff) is gone; drop it so only the
-- no-argument function exists. IF EXISTS: a fresh database never had it.
DROP FUNCTION IF EXISTS public.first_contact_purge(timestamptz);

CREATE OR REPLACE FUNCTION public.first_contact_purge()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  removed integer;
  -- 365 = MAX_COOLDOWN_DAYS in src/lib/email/first-contact.ts; change both together.
  -- "sentAt" is TIMESTAMP(3) in UTC (Prisma's default), so the cutoff is converted to UTC first.
  v_cutoff timestamp(3) := ((now() - interval '365 days') AT TIME ZONE 'UTC')::timestamp(3);
BEGIN
  -- Ö-1 / sec K2-1: an open, sealed cross-tenant-job scope, not the purpose GUC alone.
  IF NOT (coalesce(current_setting('app.system_scope', true), '') = 'on'
          AND coalesce(current_setting('app.system_scope_purpose', true), '') = 'cross-tenant-job'
          AND public.system_scope_sealed()) THEN
    RAISE EXCEPTION 'first_contact_purge: needs an open, sealed cross-tenant-job system scope' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public."FirstContact" WHERE "sentAt" < v_cutoff;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END
$fn$;

REVOKE ALL ON FUNCTION public.first_contact_purge() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.first_contact_purge() TO fabrika_app';
  END IF;
END $$;
