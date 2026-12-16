-- ─────────────────────────────────────────────────────────────────────────────
-- expert-prereg-read-only-purposes.sql — NG-407 (sec-gnd NG-398 K3-d)
--
-- ExpertPreRegistration is open to four system_scope purposes (system_scope_open). Two of them only
-- read it: 'platform-admin' (the /admin list, src/lib/expert-prereg/server/admin.ts) and
-- 'platform-aggregate' (the founder seat count, seats.ts). The system_scope policy is FOR ALL, so a
-- sealed scope of either could INSERT, UPDATE any column or DELETE (measured on fabrika_app: 1 row
-- each). Three RESTRICTIVE policies refuse every write under those two purposes; reads stay.
-- 'public-intake' (INSERT; the token writes go through SECURITY DEFINER functions) and
-- 'cross-tenant-job' (retention DELETE / UPDATE) are not touched.
--
-- prisma/rls.sql carries the same block (NG-407), byte for byte; this file applies it on a database
-- where `pnpm db:rls` has not run yet, and must come after intake-append-only.sql in apply-order.
-- Idempotent: DROP POLICY IF EXISTS, then CREATE POLICY. Rollback: expert-prereg-read-only-purposes.down.sql.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF to_regclass('public."ExpertPreRegistration"') IS NOT NULL THEN
    DROP POLICY IF EXISTS read_only_no_insert ON public."ExpertPreRegistration";
    CREATE POLICY read_only_no_insert ON public."ExpertPreRegistration" AS RESTRICTIVE FOR INSERT
      WITH CHECK ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('platform-admin', 'platform-aggregate')));
    DROP POLICY IF EXISTS read_only_no_update ON public."ExpertPreRegistration";
    CREATE POLICY read_only_no_update ON public."ExpertPreRegistration" AS RESTRICTIVE FOR UPDATE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('platform-admin', 'platform-aggregate')))
      WITH CHECK (true);
    DROP POLICY IF EXISTS read_only_no_delete ON public."ExpertPreRegistration";
    CREATE POLICY read_only_no_delete ON public."ExpertPreRegistration" AS RESTRICTIVE FOR DELETE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('platform-admin', 'platform-aggregate')));
  END IF;
END $$;
