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
  owner_role text;
  owner_super boolean;
  att        record;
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
  ELSE
    -- Existing role (NG-581): a non-superuser may not write NOSUPERUSER / NOBYPASSRLS at all, so
    -- the attributes are read and compared, and ALTER ROLE runs only for LOGIN or the password.
    -- Same rule as rls-app-role.sql; a mismatch is refused, never patched.
    SELECT * INTO att FROM pg_roles WHERE rolname = sys_role;
    IF att.rolsuper OR att.rolbypassrls OR att.rolcreatedb OR att.rolcreaterole OR NOT att.rolinherit THEN
      RAISE EXCEPTION
        '% is not NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE INHERIT. Refusing to change it: run pnpm db:rls-role:rollback, then pnpm db:rls-role.',
        sys_role;
    END IF;
    IF NOT att.rolcanlogin THEN
      EXECUTE format('ALTER ROLE %I LOGIN', sys_role);
    END IF;
    IF keep_pw THEN
      RAISE NOTICE 'role % already existed; password kept', sys_role;
    ELSE
      IF sys_pw IS NULL OR sys_pw = '' THEN
        RAISE EXCEPTION
          'fabrika.system_password is not set. Role % already exists; set the password or run with the keep flag. Password left unchanged.', sys_role;
      END IF;
      EXECUTE format('ALTER ROLE %I PASSWORD %L', sys_role, sys_pw);
      RAISE NOTICE 'role % already existed; password rotated', sys_role;
    END IF;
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

  -- 4. NG-529 (ADR-0013 C): pnpm db:rls runs as the schema owner (RELEASE_CHECKLIST §3.1 step 4)
  --    and hands public.identity_create_user to fabrika_system: ALTER FUNCTION … OWNER TO on the
  --    first run, CREATE OR REPLACE on every later one. A non-superuser may do either only as a
  --    member of fabrika_system ("must be able to SET ROLE"), so the owner of the tables (owner of
  --    public."Tenant", the convention rls:verify uses) is made one. One direction only:
  --    fabrika_system is not a member of the owner, so the sealed connection gains nothing, and
  --    enter_system_scope / identity_write_guard (which test the caller against the OWNER) are
  --    unchanged. A superuser owner (CI, local `fabrika`) needs nothing and is left alone.
  SELECT r.rolname, r.rolsuper INTO owner_role, owner_super
    FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
   WHERE c.oid = to_regclass('public."Tenant"');
  IF owner_role IS NOT NULL AND NOT owner_super AND owner_role NOT IN (sys_role, app_role)
     AND NOT pg_has_role(owner_role, sys_role, 'SET') THEN
    EXECUTE format('GRANT %I TO %I', sys_role, owner_role);
    RAISE NOTICE 'granted % to schema owner % (db:rls hands identity_create_user to it)', sys_role, owner_role;
  END IF;
END $$;
