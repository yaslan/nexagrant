-- NexaGrant: system-scope database role (fabrika_system). ADR-0013 (K-591685 = A).
--
-- Why this exists: fabrika_app used to be able to CALL enter_system_scope(), so any
-- SQL injection under the app connection could seal a system scope and write the
-- identity tables (NG-126). The seal is now refused for fabrika_app (rls.sql,
-- enter_system_scope: session_user must be fabrika_system or the owner). Sealed
-- cross-tenant work runs on a second pool that logs in as this role
-- (DATABASE_URL_SYSTEM, src/lib/system-scope.ts).
--
-- Privileges: fabrika_system INHERITS fabrika_app (GRANT fabrika_app TO fabrika_system).
-- It gets the same table and sequence grants, the same REVOKEs and the same
-- default privileges, with no second copy of those lists. The membership runs one way:
-- fabrika_app is not a member of fabrika_system, so the app connection cannot SET ROLE
-- into it. Its one extra privilege is EXECUTE on enter_system_scope (rls.sql).
--
-- NOSUPERUSER + NOBYPASSRLS: the policies must apply to it, same as fabrika_app.
--
-- The password is never stored in this file. It is read from the GUC
-- `fabrika.system_password`, which the caller sets in the same session (see
-- scripts/setup-rls-role.ts). Set `fabrika.system_password_keep` to 'on' to keep an
-- existing password unchanged.
--
-- Rollback: prisma/rls-system-role-rollback.sql

\set ON_ERROR_STOP on

DO $$
DECLARE
  sys_role   text := 'fabrika_system';
  app_role   text := 'fabrika_app';
  sys_pw     text := current_setting('fabrika.system_password', true);
  keep_pw    boolean := coalesce(current_setting('fabrika.system_password_keep', true), '') = 'on';
BEGIN
  -- The inherited grants come from fabrika_app: it has to exist first (rls-app-role.sql).
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_role) THEN
    RAISE EXCEPTION '% does not exist yet; run prisma/rls-app-role.sql first', app_role;
  END IF;

  -- 1. Role, idempotently.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = sys_role) THEN
    IF sys_pw IS NULL OR sys_pw = '' THEN
      RAISE EXCEPTION
        'fabrika.system_password is not set. Run: select set_config(''fabrika.system_password'', ''<pw>'', false); before this script.';
    END IF;
    EXECUTE format(
      'CREATE ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE INHERIT PASSWORD %L',
      sys_role, sys_pw
    );
    RAISE NOTICE 'created role %', sys_role;
  ELSIF keep_pw THEN
    EXECUTE format(
      'ALTER ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE INHERIT',
      sys_role
    );
    RAISE NOTICE 'role % already existed; password kept', sys_role;
  ELSE
    IF sys_pw IS NULL OR sys_pw = '' THEN
      RAISE EXCEPTION
        'fabrika.system_password is not set. Role % already exists; set the password or run with the keep flag. Password left unchanged.', sys_role;
    END IF;
    EXECUTE format(
      'ALTER ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE INHERIT PASSWORD %L',
      sys_role, sys_pw
    );
    RAISE NOTICE 'role % already existed; password rotated', sys_role;
  END IF;

  -- 2. Connect, and inherit everything fabrika_app is granted (one direction only).
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), sys_role);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', sys_role);
  EXECUTE format('GRANT %I TO %I', app_role, sys_role);

  -- 3. The one privilege of its own: sealing a scope. pnpm db:rls-role runs BEFORE pnpm db:rls
  --    creates enter_system_scope, so on a fresh database the function is not there yet. rls.sql
  --    grants it to fabrika_system itself when the role exists (its DO block after the function).
  IF to_regprocedure('public.enter_system_scope(text)') IS NOT NULL THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.enter_system_scope(text) TO %I', sys_role);
  END IF;
END $$;
