-- Rollback for prisma/rls-system-role.sql: removes the fabrika_system role and its
-- memberships. Destroys no data and touches no other role. fabrika_app is untouched.
--
--   pnpm db:rls-role:rollback      (removes both roles; see scripts/setup-rls-role.ts)
--
-- After running this, remove DATABASE_URL_SYSTEM from .env. Sealed system scopes then
-- have no pool to run on and fail closed (src/lib/system-scope.ts).

\set ON_ERROR_STOP on

DO $$
DECLARE
  sys_role text := 'fabrika_system';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = sys_role) THEN
    RAISE NOTICE 'role % does not exist; nothing to do', sys_role;
    RETURN;
  END IF;

  -- Default privileges, if any were ever granted to it (rls-app-role.sql grants none to it directly).
  EXECUTE format('REVOKE ALL ON FUNCTION public.enter_system_scope(text) FROM %I', sys_role);
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', sys_role);
  EXECUTE format('REVOKE ALL ON SCHEMA public FROM %I', sys_role);
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM %I', current_database(), sys_role);
  -- Membership in fabrika_app, granted by rls-system-role.sql.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    EXECUTE format('REVOKE %I FROM %I', 'fabrika_app', sys_role);
  END IF;

  EXECUTE format('DROP ROLE %I', sys_role);
  RAISE NOTICE 'dropped role %', sys_role;
END $$;

SELECT count(*) AS fabrika_system_rows_left_in_pg_roles
FROM pg_roles WHERE rolname = 'fabrika_system';
