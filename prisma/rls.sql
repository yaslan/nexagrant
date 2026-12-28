-- NexaGrant RLS policies. Apply with: pnpm db:rls  (psql -f prisma/rls.sql)
-- App role must NOT have BYPASSRLS. Each request runs: SET LOCAL app.tenant_id = '<id>';
-- Tenant-scoped tables (keep in sync with schema.prisma; scripts/check-rls.ts verifies)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Membership','Workspace','TenantProfile','ModuleState','Subscription','AddOn','CreditLedger',
    'LifetimeLicence','Invoice','TenantBillingIdentity',
    'TopicMatch','SavedSearch','Opportunity','GateDecision','ConsortiumSeat','PartnerOrg','Proposal','Effort',
    'Evidence','ConceptNote','Relationship','Interaction','SeatCandidate','AiUsageLog',
    'Evaluation','Reviewer','Criterion','Score','MeetingBrief','FollowupDoc','DualApprovalStep','ApplicationPart','Invitation',
    'TtoPortfolioItem','ApiKey','ApprovalRequest','Claim','ProposalUsage','Feedback','CalendarConnection',
    'PlanAssignment','ClaimEvidenceLink','Consent',
    'StripeEventLog','AgencyInviteCode','AuditEvent','Notification','PartnerSearchQuotaUsage',
    'InterregAnalysis','InterregAnalysisResult','InterregCriterionMark',
    'OrgReadiness','InternalApproval','PartnerBudgetShare',
    'ProjectIdea','DecisionLog',
    'NotificationPreference','NotificationEmailItem',
    'LeadOrganization','LeadContact','LeadMatch','Deal','DealActivity','DealTask',
    'ServicePackage','ServiceQuote','FunderRule','LeadEligibilityReport',
    'NgSubscription','NgAiQuotaHold','CallFitCheck','CallAiSummary','OutreachStep','ExpertAssignment','OpportunityNote','OpportunityTask',
    'ContactLog','FirstContact'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING ("tenantId" = current_setting('app.tenant_id', true))
      WITH CHECK ("tenantId" = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END $$;

-- Tables with nullable tenantId: Document, Chunk, ConceptTemplate.
-- NULL means "platform row, visible to every tenant" — that is the point of it.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Document','Chunk','ConceptTemplate'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_or_shared ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_or_shared ON %I
      USING ("tenantId" IS NULL OR "tenantId" = current_setting('app.tenant_id', true))
      WITH CHECK ("tenantId" IS NULL OR "tenantId" = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END $$;

-- AuditEvent is in the strict loop above, although its tenantId is nullable
-- (TASK-MULUJ8O4JH1PF). A NULL there means "this event belongs to NO tenant" —
-- plan publish / archive / delete / visibility changes by a platform admin, and
-- a KVKK/GDPR erasure or export by a user with no membership. Under the shared
-- policy it carried from TASK-MTU6HUB8FUHMG C-2 to here, `"tenantId" IS NULL`
-- made every one of those rows readable by EVERY tenant (measured: 331 of 331
-- NULL rows, with the platform admin's actorId, visible to tenant A through
-- fabrika_app) and let any tenant INSERT a forged NULL row into the platform
-- audit log.
--
-- Under strict isolation `NULL = 'x'` is NULL, so a tenant session neither sees
-- nor writes those rows. They are written and read through the `system_scope`
-- policy below — withSystemScope() in the three erasure/export writers, in
-- plan-repository's platform writes, and at /admin/audit — which is what C-2
-- actually needed: the erasure record is kept, it is just no longer public.
-- The C-2 policy must be DROPPED, not left beside this one: permissive policies
-- OR together, so a leftover tenant_or_shared would keep the leak open.
-- Mirrored in prisma/migrations/auditevent-null-system-only.sql.
DROP POLICY IF EXISTS tenant_or_shared ON "AuditEvent";

-- The public pricing page counts lifetime licences from outside any tenant, so
-- under `tenant_isolation` it would read zero and report "no owners yet" while
-- licences existed. This function is the narrow exception: SECURITY DEFINER, no
-- arguments, and it returns a single integer — never a row, so no tenant is
-- identifiable through it. Mirrored in
-- prisma/migrations/add-lifetime-licence.sql; both are CREATE OR REPLACE with
-- the same body, so re-running either is a no-op.
CREATE OR REPLACE FUNCTION public.lifetime_licence_count()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $fn$ SELECT count(*)::int FROM "LifetimeLicence" $fn$;

COMMENT ON FUNCTION public.lifetime_licence_count() IS 'Cross-tenant count for the public scarcity badge. Returns a number only — never a row.';

-- Platform tables (Plan, PlanVersion, PlanFeature; M17's assessment grids
-- InterregRubric, InterregRubricCriterion — FO-186; the NexaGrant plan catalogue
-- NgPlan, NgPlanFeature, NgPlanPrice, NgTrialPolicy — NG-57): readable by anyone, never
-- writable through a tenant connection. A policy names exactly one command, and
-- an INSERT policy is expressed with WITH CHECK rather than USING, so the three
-- write commands need three policies. Platform writes run as the owning role
-- (which is not FORCEd here) — the app role fabrika_app is refused.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Plan','PlanVersion','PlanFeature','InterregRubric','InterregRubricCriterion',
                         'NgPlan','NgPlanFeature','NgPlanPrice','NgTrialPolicy'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS platform_read ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS platform_write ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS platform_no_insert ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS platform_no_update ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS platform_no_delete ON %I', t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT USING (true)', t);
    EXECUTE format('CREATE POLICY platform_no_insert ON %I FOR INSERT WITH CHECK (false)', t);
    EXECUTE format('CREATE POLICY platform_no_update ON %I FOR UPDATE USING (false)', t);
    EXECUTE format('CREATE POLICY platform_no_delete ON %I FOR DELETE USING (false)', t);
  END LOOP;
END $$;

-- The M17 rubric tables are not writable through fabrika_app at the privilege level
-- either (FO-186, se-fb D3): db:rls-role grants DML on every table, so this is
-- repeated on each run. Plan* keep their grants (out of scope here).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public."InterregRubric", public."InterregRubricCriterion" FROM fabrika_app;
    -- NG-57: the NexaGrant plan catalogue, same reasoning (prices are entered by the platform as owner).
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public."NgPlan", public."NgPlanFeature", public."NgPlanPrice", public."NgTrialPolicy" FROM fabrika_app;
  END IF;
END $$;

-- Policy-less platform tables (TASK-MUWDA86A7U4LK): no tenantId, no policy, RLS
-- off, on purpose — policylessSystemWide() in scripts/rls-models.ts, which
-- tests/rls-coverage.test.ts pins this list to. Supabase's `ensure_rls` event
-- trigger (platform-owned; we do not touch it) ENABLEs RLS on every new table
-- in public, and with no policy that is deny-all for fabrika_app: BlogPost read
-- 0 rows and refused every INSERT on live (06.10.2026, TASK-MUTP1R1C13GE3).
-- Only a table whose RLS is actually on is altered, so on a healthy database
-- this takes no lock and needs no ownership. The ALTER is schema-qualified like the
-- guard, so a search_path without public cannot aim it at another table.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Account','AddOnCatalog','BlogPost','Call','CallDocument','CordisCoParticipation','CordisImportRun',
    'CordisOrganization','CordisParticipation','CordisPartnerProfile','CordisProject',
    'CordisProjectSciVoc','CordisProjectTopic','ModuleCatalog','PartnerProfileSnapshot',
    'PartnerSearchAnnouncement','PartnerSearchIngestionRun','PartnerSearchTopicStat','PicLookupBudget','PlatformSetting','Programme',
    'RateLimitWindow',
    'RawFetch','Session','SystemAlert','Tenant','Topic','TopicStat',
    'UnmatchedOrganization','User','VerificationToken'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_class WHERE oid = to_regclass(format('public.%I', t)) AND relrowsecurity) THEN
      EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', t);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Sanctioned cross-tenant scope (TASK-MTVTPVTEBCF5Z, slice 6; signed in
-- TASK-MUOGMQK3JAH4Y).
--
-- The policies above answer "which tenant is asking". Thirty-five call sites in
-- src/** have no answer to give and are still correct: the API-key lookup that
-- DISCOVERS the tenant, the GDPR export that spans every tenant a data subject
-- belongs to, the platform-admin consoles, the cron fan-outs whose tenant set is
-- the query's OUTPUT. Every one of them is recorded, with a reason read out of
-- its own file, in scripts/tenant-bypass-baseline.json.
--
-- Under the local `fabrika` role (SUPERUSER, BYPASSRLS) they work by accident.
-- Under `fabrika_app` (NOBYPASSRLS) they return ZERO ROWS — measured, not
-- feared: 17 Membership rows across 7 tenants read back as 0. So the day the
-- app stops being BYPASSRLS is the day API-key auth, the magic-token partner
-- portal, GDPR export and the daily alert fan-out all fail silently.
--
-- This gives them a door instead of a hole:
--
--   * `system_scope` is a SEPARATE, PERMISSIVE policy. Permissive policies OR
--     together, so `tenant_isolation` is not touched, not reworded, and not
--     weakened — which also keeps every migration's copy of its wording valid
--     (scripts/rls-migrations.ts compares them byte for byte).
--   * It opens only while `app.system_scope` is 'on' AND one of two things
--     holds (system_scope_open() below):
--       1. the caller holds the privileges of the table's OWNER. The owner can
--          `ALTER TABLE … NO FORCE ROW LEVEL SECURITY` anyway, so letting its
--          own plain `SET app.system_scope = 'on'` through gives it nothing it
--          did not have. This is the path of scripts/apply-migrations.sh (I-1,
--          TASK-MUOEGWSV8I7H0), of the SECURITY DEFINER functions that turn
--          `app.system_scope` on in their body (they run as the owner), and of the
--          go-live checks in docs/RELEASE_CHECKLIST.md.
--       2. `app.system_scope_token` carries this transaction's seal, which only
--          enter_system_scope(purpose) can compute: a SHA-256 over a secret in
--          fabrika_private.system_scope_key (no role but its owner can read
--          it), the backend pid, transaction_timestamp() and the purpose. A seal
--          copied out of an earlier transaction does not match the next one, and
--          a seal issued for one purpose does not match another (NG-187).
--
-- Why the seal: `app.system_scope` is a placeholder parameter, so it is
-- USERSET and PostgreSQL has no way to stop a role from setting it. Before
-- TASK-MUOGMQK3JAH4Y this file said "the only way to set it is
-- enter_system_scope(purpose)" and "REVOKE EXECUTE closes the door". Both were
-- wrong: fabrika_app opened every tenant's rows with a plain `SET`, `SET LOCAL`,
-- `set_config()`, `PGOPTIONS='-c app.system_scope=on'` or `options=` in its
-- connection string (measured, İNCELEME-115 Ö-1: 0 → every row). Now the GUC
-- alone opens nothing for a role that does not own the table, and
-- `REVOKE EXECUTE ON FUNCTION enter_system_scope` really does close the app's
-- door.
--
-- What it is still NOT: a boundary against a compromised app process. The app
-- role may CALL enter_system_scope — any purpose on the list — so a SQL
-- injection that can run any injected expression, even inside a SELECT subquery or CTE
-- (not necessarily a standalone statement), can open the scope. RLS stays a
-- guard against FORGETTING to scope and against forging the flag, not against
-- an attacker who runs our code. A hard boundary needs a second connection
-- under a role the tenant path does not hold — see
-- docs/agent-results/TASK-MTVTPVTEBCF5Z-de-fb.md §6 (1-3-1) and
-- docs/adr/ADR-0009-signed-system-scope.md.
--
-- One purpose is narrowed by table (FO-52, K-569554 = C): 'public-intake' is
-- the anonymous expert form, so a sealed scope with that purpose opens only
-- ExpertPreRegistration, ExpertFounderCounter (the founder-number counter
-- the same verification writes) and ExpertPreRegAttempt (the per-IP submission
-- counter the same registration writes, FO-26). Every other system_scope table stays shut to
-- it, reads and writes alike. The other five purposes are not narrowed. The
-- purpose is read from app.system_scope_purpose, which is USERSET like the
-- flag, but the seal binds it (NG-187, SEC NG-185 F-2): enter_system_scope
-- seals the purpose it was given, and system_scope_sealed() recomputes the
-- seal over the purpose the GUC holds NOW. A `SET LOCAL app.system_scope_purpose
-- = 'platform-admin'` after enter_system_scope('expert-directory') no longer
-- widens the scope; it breaks the seal and every sealed path reads 0 rows and
-- writes nothing until enter_system_scope is called again. This still guards
-- against a call site that reaches for the wrong table, not against code that
-- can call enter_system_scope('<another purpose>') — that code could open
-- everything anyway. A new table the form needs goes into the list in system_scope_open()
-- on purpose; until then a write there is an RLS error and a read is 0 rows.
--
-- The reverse direction (FO-92, FO-21 O4): the expert's personal data
-- (ExpertPreRegistration, ExpertPreRegAttempt) opens in a sealed scope only for
-- the purposes that handle it: 'public-intake' (the form), 'platform-admin' (the
-- list and CSV), 'platform-aggregate' (the seat count) and 'cross-tenant-job'
-- (the retention purge, FO-50). 'tenant-discovery' and 'subject-scoped' read 0
-- rows there and cannot write. The same USERSET limit applies: this guards
-- against a call site that reaches for the wrong table, not against code that
-- names a purpose on the list. A new purpose that must see an expert goes into
-- the list in system_scope_open() on purpose.
--
-- NG-175 (SEC NG-170 O-1, D-1): the same narrowing for the readiness lead tables.
-- PublicLead (the anonymous visitor's name, e-mail, organisation and routing
-- outcome) opens only for 'public-intake' (the form), 'platform-admin' (/admin/leads
-- and the unmatched worklist) and 'cross-tenant-job' (the forwarder and the nightly
-- purge); 'public-intake' may reach it in the first place. ProvinceLeadRoute opens
-- only for 'platform-admin' and 'cross-tenant-job'.
--
-- NG-367 Ö-3 (SEC NG-363): the cookie banner's consent record has its own purpose.
-- 'cookie-consent' opens CookieConsentRecord and nothing else; CookieConsentRecord
-- opens only for 'cookie-consent', 'platform-admin' and 'cross-tenant-job'. Until
-- NG-367 the write ran under 'public-intake', which also opened PublicLead and the
-- expert tables inside the same transaction.
-- Deploy order for that change: the code calls enter_system_scope('cookie-consent'),
-- which raises "unknown purpose" (the save answers 500) until this file has run, so
-- `pnpm db:rls` goes before the app restart, as for every change here.
--
-- Deploy order: this is applied by `pnpm db:rls`. Code that calls
-- withSystemScope() reads zero rows until it has run, exactly like every other
-- policy change in this file. The role that runs it must be allowed to create
-- a schema in the database (the owner in docs/RELEASE_CHECKLIST.md §3.1 is).
-- ---------------------------------------------------------------------------

-- The secret. Its own schema so `prisma db push` never sees it as a table to
-- drop, and so db:rls-role's `GRANT … ON ALL TABLES IN SCHEMA public` never
-- reaches it. Generated once; re-running keeps it, so seals issued by
-- in-flight transactions stay valid across a re-apply. Rotate with
-- `TRUNCATE fabrika_private.system_scope_key` and `pnpm db:rls`.
CREATE SCHEMA IF NOT EXISTS fabrika_private;
REVOKE ALL ON SCHEMA fabrika_private FROM PUBLIC;
CREATE TABLE IF NOT EXISTS fabrika_private.system_scope_key (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  secret text NOT NULL
);
REVOKE ALL ON TABLE fabrika_private.system_scope_key FROM PUBLIC;
INSERT INTO fabrika_private.system_scope_key (secret)
  VALUES (replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
  ON CONFLICT (singleton) DO NOTHING;

-- This transaction's seal for one purpose. Callable by nobody but its owner;
-- it is reached only through the two SECURITY DEFINER functions below. The
-- secret comes first and last, so neither a prefix nor an extension of a seal
-- is another valid seal. transaction_timestamp() is the same for every
-- statement of one transaction and different for the next one on the same
-- backend. The purpose is the one field the caller chooses, and it is the only
-- variable-length field between pid/timestamp and the closing secret, so two
-- different purposes never hash the same input (NG-187). A NULL purpose gives a
-- NULL seal, which matches nothing.
-- SECURITY DEFINER (NG-529, ADR-0013 option C): the key table is readable by its owner only, so the
-- seal is computed as the owner and a caller needs only EXECUTE. Granted to fabrika_system below
-- (identity_create_user runs as that role). Still no grant to fabrika_app.
CREATE OR REPLACE FUNCTION fabrika_private.system_scope_seal(purpose text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
PARALLEL RESTRICTED
SET search_path = pg_catalog
AS $fn$
  SELECT encode(sha256(convert_to(
           k.secret || '|' || pg_backend_pid()::text || '|' ||
           extract(epoch FROM transaction_timestamp())::text || '|' ||
           purpose || '|' || k.secret,
           'UTF8')), 'hex')
    FROM fabrika_private.system_scope_key k
$fn$;
REVOKE ALL ON FUNCTION fabrika_private.system_scope_seal(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.enter_system_scope(purpose text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
BEGIN
  -- The closed list is duplicated in src/lib/system-scope.ts on purpose: the
  -- application refuses an unknown purpose before the round trip, and the
  -- database refuses it again for anything that reaches it another way.
  -- tests/system-scope.live.test.ts asserts the two lists are identical.
  IF purpose IS NULL OR purpose NOT IN (
    'tenant-discovery',
    'subject-scoped',
    'platform-admin',
    'platform-aggregate',
    'cross-tenant-job',
    'public-intake',
    'expert-directory',
    'cookie-consent'
  ) THEN
    RAISE EXCEPTION 'enter_system_scope: unknown purpose %', coalesce(purpose, '<null>')
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- ADR-0013 (K-591685 = A): only the system role (fabrika_system, second pool in
  -- src/lib/system-scope.ts) or the owner may seal a scope. Inside a SECURITY DEFINER
  -- function current_user is the OWNER, so the caller is read from session_user (the
  -- login role). fabrika_app is refused here, which is what closes the injection path.
  IF NOT (session_user = 'fabrika_system' OR pg_has_role(session_user, current_user, 'USAGE')) THEN
    RAISE EXCEPTION 'enter_system_scope: login role % may not seal a system scope (ADR-0013)', session_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- is_local => true: transaction-scoped. There is deliberately no
  -- exit_system_scope() — COMMIT and ROLLBACK are the exit, so a caller cannot
  -- leak the scope by forgetting to close it. The seal is what makes the flag
  -- count for a role that does not own the tables (system_scope_open()).
  PERFORM set_config('app.system_scope_token', fabrika_private.system_scope_seal(purpose), true);
  PERFORM set_config('app.system_scope', 'on', true);
  PERFORM set_config('app.system_scope_purpose', purpose, true);
  RETURN purpose;
END
$fn$;

COMMENT ON FUNCTION public.enter_system_scope(text) IS
  'Opens the system_scope RLS policy for the current transaction only: sets app.system_scope, app.system_scope_purpose and the transaction seal over that purpose in app.system_scope_token (NG-187: changing the purpose afterwards breaks the seal). Single entry point for the cross-tenant call sites recorded in scripts/tenant-bypass-baseline.json. REVOKE EXECUTE to close it.';

-- Nobody by default; the app role by name. Guarded because prisma/rls.sql runs
-- on databases where `pnpm db:rls-role` has not been run yet, and the grant is
-- re-asserted from prisma/rls-app-role.sql for the opposite order.
-- ADR-0013 (K-591685 = A): the app role gets NO execute here. Sealing belongs to
-- fabrika_system (prisma/rls-system-role.sql), reached through its own pool. The
-- REVOKE below also withdraws a grant that an earlier run of this file gave fabrika_app.
REVOKE ALL ON FUNCTION public.enter_system_scope(text) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.enter_system_scope(text) FROM fabrika_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_system') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.enter_system_scope(text) TO fabrika_system';
  END IF;
END $$;

-- Does app.system_scope_token hold THIS transaction's seal for the purpose
-- app.system_scope_purpose holds NOW? SECURITY DEFINER because only the owner
-- can read the secret; it returns a boolean and nothing else, so every role
-- subject to the policy may call it. No argument on purpose: the policies call
-- it as system_scope_sealed(), and the purpose it checks is the very value the
-- purpose tests in system_scope_open() and the ExpertDirectoryEntry view read, so the seal
-- and the narrowing cannot disagree (NG-187).
CREATE OR REPLACE FUNCTION public.system_scope_sealed()
RETURNS boolean
LANGUAGE sql
STABLE
PARALLEL RESTRICTED
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
  SELECT coalesce(current_setting('app.system_scope_token', true)
                    = fabrika_private.system_scope_seal(current_setting('app.system_scope_purpose', true)), false)
$fn$;

-- NG-187: the purpose-free seal is gone. Dropped only after both callers above
-- point at system_scope_seal(text); SQL function bodies are not dependency-
-- tracked, so nothing else can still name it. Idempotent.
DROP FUNCTION IF EXISTS fabrika_private.system_scope_seal();

-- The policy predicate. SECURITY INVOKER on purpose: current_user must be the
-- role running the query (inside a SECURITY DEFINER function that is the
-- function's owner, which is why the definer functions keep working).
-- 'USAGE' = holds the owner's privileges, the same test PostgreSQL applies to
-- ALTER TABLE. fabrika_app owns nothing and is a member of no role.
CREATE OR REPLACE FUNCTION public.system_scope_open(tbl regclass)
RETURNS boolean
LANGUAGE sql
STABLE
PARALLEL RESTRICTED
SET search_path = pg_catalog
AS $fn$
  SELECT coalesce(current_setting('app.system_scope', true) = 'on', false)
     AND (pg_has_role(current_user,
                      (SELECT c.relowner FROM pg_class c WHERE c.oid = tbl),
                      'USAGE')
          OR (public.system_scope_sealed()
              -- FO-52: public-intake opens the expert form's tables only
              -- (ExpertPreRegAttempt: FO-26).
              -- to_regclass, not '…'::regclass: a table missing on this
              -- database (ExpertFounderCounter before its migration) is NULL
              -- here and simply not on the list, instead of an error in every
              -- system_scope policy. IS TRUE turns that NULL into false.
              AND (coalesce(current_setting('app.system_scope_purpose', true), '') <> 'public-intake'
                   OR (tbl IN (to_regclass('public."ExpertPreRegistration"'),
                               to_regclass('public."ExpertFounderCounter"'),
                               to_regclass('public."ExpertPreRegAttempt"'),
                               to_regclass('public."PublicLead"'))) IS TRUE)
              -- NG-367 Ö-3 (SEC NG-363): cookie-consent opens the banner's consent
              -- record and nothing else (not the expert or readiness forms' tables).
              AND (coalesce(current_setting('app.system_scope_purpose', true), '') <> 'cookie-consent'
                   OR (tbl = to_regclass('public."CookieConsentRecord"')) IS TRUE)
              -- FO-92: the expert's personal data opens only for the purposes
              -- that handle it. IS NOT TRUE: a missing table (NULL) is simply
              -- not on the list, like above.
              AND ((tbl IN (to_regclass('public."ExpertPreRegistration"'),
                            to_regclass('public."ExpertPreRegAttempt"'))) IS NOT TRUE
                   OR coalesce(current_setting('app.system_scope_purpose', true), '')
                        IN ('public-intake', 'platform-admin', 'platform-aggregate', 'cross-tenant-job'))
              -- NG-175 (SEC NG-170 O-1): the readiness visitor's personal data opens only
              -- for the form, the platform-admin lists and the forwarder/retention jobs.
              AND ((tbl = to_regclass('public."PublicLead"')) IS NOT TRUE
                   OR coalesce(current_setting('app.system_scope_purpose', true), '')
                        IN ('public-intake', 'platform-admin', 'cross-tenant-job'))
              -- NG-54 Ö-2 (lawyer Q6): the platform-wide do-not-write list opens only for the
              -- person's own request (subject-scoped), the platform console and the retention job.
              AND ((tbl = to_regclass('public."ContactBlock"')) IS NOT TRUE
                   OR coalesce(current_setting('app.system_scope_purpose', true), '')
                        IN ('subject-scoped', 'platform-admin', 'cross-tenant-job'))
              -- NG-9: the cookie consent records (anonymous visitor id) open only for the banner's
              -- write, the platform-admin console and a retention job. NG-367 Ö-3: the write
              -- has its own purpose; public-intake no longer reaches this table.
              AND ((tbl = to_regclass('public."CookieConsentRecord"')) IS NOT TRUE
                   OR coalesce(current_setting('app.system_scope_purpose', true), '')
                        IN ('cookie-consent', 'platform-admin', 'cross-tenant-job'))
              -- NG-175 (SEC NG-170 D-1): the province -> consultancy map opens only for the
              -- platform-admin console and the lead forwarder.
              AND ((tbl = to_regclass('public."ProvinceLeadRoute"')) IS NOT TRUE
                   OR coalesce(current_setting('app.system_scope_purpose', true), '')
                        IN ('platform-admin', 'cross-tenant-job'))
              -- NG-635: the development agencies and their provinces: the same two purposes as
              -- ProvinceLeadRoute (the console and the retention/cross-tenant job; scripts/check-rls-live.ts
              -- writes its read probe under cross-tenant-job).
              AND (((tbl = to_regclass('public."RegionalProgram"')) IS NOT TRUE
                    AND (tbl = to_regclass('public."RegionalProgramProvince"')) IS NOT TRUE)
                   OR coalesce(current_setting('app.system_scope_purpose', true), '')
                        IN ('platform-admin', 'cross-tenant-job'))
              -- NG-52/NG-188: expert-directory opens no table through this policy. Its
              -- one read is the view "ExpertDirectoryEntry" below (card columns of
              -- verified and visibility-consented rows of ExpertPreRegistration).
              AND coalesce(current_setting('app.system_scope_purpose', true), '') <> 'expert-directory'))
$fn$;

COMMENT ON FUNCTION public.system_scope_open(regclass) IS
  'system_scope RLS predicate: app.system_scope is on AND (caller holds the table owner''s privileges OR app.system_scope_token is this transaction''s seal from enter_system_scope). Purpose public-intake opens only ExpertPreRegistration, ExpertFounderCounter, ExpertPreRegAttempt and PublicLead (FO-52, FO-26, NG-175); purpose cookie-consent opens only CookieConsentRecord (NG-367); ExpertPreRegistration and ExpertPreRegAttempt open only for public-intake, platform-admin, platform-aggregate and cross-tenant-job (FO-92); PublicLead only for public-intake, platform-admin and cross-tenant-job (NG-175); ContactBlock only for subject-scoped, platform-admin and cross-tenant-job (NG-54); CookieConsentRecord only for cookie-consent, platform-admin and cross-tenant-job (NG-9, NG-367); ProvinceLeadRoute only for platform-admin and cross-tenant-job (NG-175); RegionalProgram and RegionalProgramProvince only for platform-admin and cross-tenant-job (NG-635); expert-directory opens nothing here (NG-52; its one read is the view ExpertDirectoryEntry, NG-188). TASK-MUOGMQK3JAH4Y.';
-- ADR-0013 (decision, dev): fabrika_system is not the table owner, so the owner-only path above
-- refuses its writes. The plan catalogue (Plan, PlanVersion, PlanFeature) is written by the
-- platform console through withSystemScope('platform-admin') (src/lib/billing/plan-repository.ts).
-- platform_admin_write opens INSERT/UPDATE/DELETE for that purpose and for nothing else: the seal
-- comes from enter_system_scope, which only fabrika_system may call, and the purpose must be
-- 'platform-admin'. The platform_no_* policies above stay as they are.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Plan','PlanVersion','PlanFeature'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS platform_admin_write ON %I', t);
    EXECUTE format(
      'CREATE POLICY platform_admin_write ON %I FOR ALL
         USING ((SELECT public.system_scope_open(%L::regclass)) AND coalesce(current_setting(''app.system_scope_purpose'', true), '''') = ''platform-admin'')
         WITH CHECK ((SELECT public.system_scope_open(%L::regclass)) AND coalesce(current_setting(''app.system_scope_purpose'', true), '''') = ''platform-admin'')',
      t, '"' || t || '"', '"' || t || '"');
  END LOOP;
END $$;


-- The policy itself, over every table that already carries one of the two
-- tenant policies. Derived from pg_policies rather than a third hand-kept table
-- array: a list that can drift from the two above is a list that will.
-- `(SELECT …)` makes the predicate an InitPlan: evaluated once per statement,
-- not once per row.
DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT DISTINCT tablename FROM pg_policies
    WHERE schemaname = 'public' AND policyname IN ('tenant_isolation', 'tenant_or_shared')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS system_scope ON %I', t);
    EXECUTE format($p$CREATE POLICY system_scope ON %I
      USING ((SELECT public.system_scope_open(%L::regclass)))
      WITH CHECK ((SELECT public.system_scope_open(%L::regclass)))$p$,
      t, quote_ident(t), quote_ident(t));
  END LOOP;
END $$;

-- ExpertPreRegistration (FO-45, K-562266 = A): personal data of experts, with no
-- tenant. RLS is ON and the one policy is system_scope, so fabrika_app reads and
-- writes it only inside withSystemScope(). Outside that scope it sees 0 rows and
-- refuses every write. Its purposes: 'public-intake' (registration, verification),
-- 'platform-aggregate' (seat count), 'platform-admin' (list and CSV),
-- 'cross-tenant-job' (retention purge, FO-50); system_scope_open() shuts it to the
-- other purposes (FO-92). Same policy body as the loop above. See prisma/migrations/expert-prereg-rls-mail-quota.sql.
ALTER TABLE public."ExpertPreRegistration" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS system_scope ON public."ExpertPreRegistration";
CREATE POLICY system_scope ON public."ExpertPreRegistration"
  USING ((SELECT public.system_scope_open('"ExpertPreRegistration"'::regclass)))
  WITH CHECK ((SELECT public.system_scope_open('"ExpertPreRegistration"'::regclass)));

-- NG-52 (TASK-MW2SU1H9BLCGV) + NG-188 (SEC NG-185 F-1b): the M8 candidate query reads
-- the expert pool as a directory, through the view "ExpertDirectoryEntry" and nothing else.
-- Until NG-188 it was a SELECT policy `expert_directory` on the base table: it filtered
-- ROWS, not columns, so inside the sealed 'expert-directory' scope fabrika_app could read
-- fullName, email, orcid, linkedinUrl, ipHash and verifyTokenHash of every listed expert
-- (NG-185 measurement). Column GRANTs on the base table are no answer: public-intake reads
-- and writes those same columns as fabrika_app. So the purpose gets its own read surface:
--
--   * the view carries only the card columns (id, founderNumber, province, isFreelancer,
--     roles, programmes, expertiseAreas, languages) and "listOrder", a row number in the
--     order M8 reads them (founderNumber, then createdAt, then id) so createdAt itself
--     never leaves the table;
--   * its WHERE is the old policy, word for word: sealed scope + purpose = 'expert-directory'
--     + status = 'verified' + "visibilityConsentAt" IS NOT NULL. It runs with the view
--     owner's rights (security_invoker off, the default), and the owner bypasses RLS on
--     ExpertPreRegistration (no FORCE), so this WHERE is the guard, not RLS. Owned by
--     anyone but the table owner the base read falls under RLS, where 'expert-directory'
--     opens nothing: 0 rows, fail closed;
--   * security_barrier: the caller's own predicates (a leaky function in its WHERE) cannot
--     run on a row before the view's WHERE has removed it;
--   * the window function makes the view not auto-updatable, so no INSERT, UPDATE or DELETE
--     can reach the base table through it as the owner, even for a role that holds the
--     write privilege (`GRANT … ON ALL TABLES` in db:rls-role covers views);
--   * fabrika_app gets SELECT and nothing else (rls-app-role.sql revokes the rest too).
--
-- And the base table no longer has the policy: 'expert-directory' opens no row of
-- ExpertPreRegistration (system_scope_open() is false for it), so the NG-183 block below
-- keeps exactly {system_scope} there with no exception. See
-- prisma/migrations/expert-directory-view.sql; rls:verify probeExpertDirectory measures it.
-- NG-206 (D-B2): copies of this file from before NG-188 create `expert_directory` on the base table
-- again; running them with `pnpm db:rls` on a database that has this view brings PII back. Do not
-- run an old rls.sql on the shared database. See docs/GATE.md.
DROP POLICY IF EXISTS expert_directory ON public."ExpertPreRegistration";
-- DROP + CREATE, not CREATE OR REPLACE: a drifted view (an extra column) cannot be
-- narrowed by OR REPLACE, so `pnpm db:rls` rebuilds it. Nothing depends on it; the
-- grants are re-applied right below.
DROP VIEW IF EXISTS public."ExpertDirectoryEntry";
CREATE VIEW public."ExpertDirectoryEntry" WITH (security_barrier = true) AS
  SELECT e.id,
         e."founderNumber",
         e.province,
         e."isFreelancer",
         e.roles,
         e.programmes,
         e."expertiseAreas",
         e.languages,
         row_number() OVER (ORDER BY e."founderNumber" ASC NULLS LAST, e."createdAt" ASC, e.id ASC) AS "listOrder"
    FROM public."ExpertPreRegistration" e
   WHERE (SELECT coalesce(current_setting('app.system_scope', true) = 'on', false)
                 AND coalesce(current_setting('app.system_scope_purpose', true), '') = 'expert-directory'
                 AND public.system_scope_sealed())
     AND e.status = 'verified'
     AND e."visibilityConsentAt" IS NOT NULL;
COMMENT ON VIEW public."ExpertDirectoryEntry" IS
  'NG-188: the M8 expert directory. Card columns only (no name, e-mail, ORCID, LinkedIn, IP or token), verified + visibility-consented rows only, and only inside a sealed enter_system_scope(''expert-directory''). Not updatable. fabrika_app: SELECT only.';
REVOKE ALL ON public."ExpertDirectoryEntry" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    REVOKE ALL ON public."ExpertDirectoryEntry" FROM fabrika_app;
    GRANT SELECT ON public."ExpertDirectoryEntry" TO fabrika_app;
  END IF;
END $$;

-- ExpertPreRegAttempt (FO-26, TASK-MVBLYRLP9ID93): the per-IP submission counter of the
-- same pre-registration (HMAC of an IP, pseudonymous personal data). Same standing and
-- same policy as ExpertPreRegistration: written and counted only inside
-- withSystemScope('public-intake'), which system_scope_open() opens for it. Skipped
-- on a database whose chain has not created the table yet; the migration has the
-- same block. See prisma/migrations/add-expert-pre-reg-attempt.sql.
DO $$
BEGIN
  IF to_regclass('public."ExpertPreRegAttempt"') IS NOT NULL THEN
    ALTER TABLE public."ExpertPreRegAttempt" ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS system_scope ON public."ExpertPreRegAttempt";
    CREATE POLICY system_scope ON public."ExpertPreRegAttempt"
      USING ((SELECT public.system_scope_open('"ExpertPreRegAttempt"'::regclass)))
      WITH CHECK ((SELECT public.system_scope_open('"ExpertPreRegAttempt"'::regclass)));
  END IF;
END $$;

-- CookieConsentRecord (NG-9): one row per saved cookie choice (anonymous visitor id,
-- categories, policy version, time). Same standing as ExpertPreRegAttempt: written only
-- inside withSystemScope('cookie-consent') (src/lib/cookie-consent-record.ts; its own
-- purpose since NG-367 Ö-3, 'public-intake' before), which system_scope_open() opens for it. Skipped on a database whose chain has not created
-- the table yet; prisma/migrations/add-cookie-consent-record.sql has the same block.
DO $$
BEGIN
  IF to_regclass('public."CookieConsentRecord"') IS NOT NULL THEN
    ALTER TABLE public."CookieConsentRecord" ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS system_scope ON public."CookieConsentRecord";
    CREATE POLICY system_scope ON public."CookieConsentRecord"
      USING ((SELECT public.system_scope_open('"CookieConsentRecord"'::regclass)))
      WITH CHECK ((SELECT public.system_scope_open('"CookieConsentRecord"'::regclass)));
  END IF;
END $$;

-- ContactBlock (NG-54, lawyer Q6 2026-12-08): the platform-wide "do not write to me" list,
-- keyed by an HMAC of the address (never the address). No tenant; read and written only inside
-- withSystemScope('subject-scoped') (src/lib/email/first-contact-store.ts). Skipped on a database
-- whose chain has not created the table yet; prisma/migrations/add-first-contact-rules.sql has
-- the same block.
DO $$
BEGIN
  IF to_regclass('public."ContactBlock"') IS NOT NULL THEN
    ALTER TABLE public."ContactBlock" ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS system_scope ON public."ContactBlock";
    CREATE POLICY system_scope ON public."ContactBlock"
      USING ((SELECT public.system_scope_open('"ContactBlock"'::regclass)))
      WITH CHECK ((SELECT public.system_scope_open('"ContactBlock"'::regclass)));
    -- A block is lifted by deleting it, never edited; db:rls-role grants UPDATE on every table.
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
      REVOKE UPDATE, TRUNCATE ON public."ContactBlock" FROM fabrika_app;
    END IF;
  END IF;
  -- FirstContact (NG-54, lawyer Q5): append-only for the app; a deleted row would reopen the
  -- cooldown for other tenants. Its policies come from the tenant loop above.
  IF to_regclass('public."FirstContact"') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON public."FirstContact" FROM fabrika_app;
  END IF;
END $$;

-- ExpertFounderCounter (FO-50, K-568932 = A): the one-row founder-number counter of
-- the table above, so a purged row never frees its number. No personal data; the
-- same policy and purposes ('public-intake' verify, 'platform-aggregate' seats,
-- 'cross-tenant-job' purge). See prisma/migrations/add-expert-founder-counter.sql.
-- Guarded: a database built before that migration has no table yet.
DO $$
BEGIN
  IF to_regclass('public."ExpertFounderCounter"') IS NOT NULL THEN
    ALTER TABLE public."ExpertFounderCounter" ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS system_scope ON public."ExpertFounderCounter";
    CREATE POLICY system_scope ON public."ExpertFounderCounter"
      USING ((SELECT public.system_scope_open('"ExpertFounderCounter"'::regclass)))
      WITH CHECK ((SELECT public.system_scope_open('"ExpertFounderCounter"'::regclass)));
    -- Never emptied by the app role (crw-fb Ö-1); db:rls-role grants DELETE on every table.
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
      REVOKE DELETE, TRUNCATE ON public."ExpertFounderCounter" FROM fabrika_app;
    END IF;
  END IF;
END $$;

-- ProvinceLeadRoute (NG-167): province -> consultancy tenant map for readiness leads. Platform data
-- managed by the platform admin; a tenant (even the target) reads 0 rows. Same policy as above.
-- See prisma/migrations/add-province-lead-route.sql. Guarded: older databases have no table yet.
DO $$
BEGIN
  IF to_regclass('public."ProvinceLeadRoute"') IS NOT NULL THEN
    ALTER TABLE public."ProvinceLeadRoute" ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS system_scope ON public."ProvinceLeadRoute";
    CREATE POLICY system_scope ON public."ProvinceLeadRoute"
      USING ((SELECT public.system_scope_open('"ProvinceLeadRoute"'::regclass)))
      WITH CHECK ((SELECT public.system_scope_open('"ProvinceLeadRoute"'::regclass)));
  END IF;
END $$;

-- RegionalProgram / RegionalProgramProvince (NG-635): development agencies and their provinces.
-- Platform data managed by the platform admin; no tenant reads it. Same policy as ProvinceLeadRoute.
-- See prisma/migrations/add-regional-programs.sql. Guarded: older databases have no table yet.
DO $$
BEGIN
  IF to_regclass('public."RegionalProgram"') IS NOT NULL THEN
    ALTER TABLE public."RegionalProgram" ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS system_scope ON public."RegionalProgram";
    CREATE POLICY system_scope ON public."RegionalProgram"
      USING ((SELECT public.system_scope_open('"RegionalProgram"'::regclass)))
      WITH CHECK ((SELECT public.system_scope_open('"RegionalProgram"'::regclass)));
  END IF;
  IF to_regclass('public."RegionalProgramProvince"') IS NOT NULL THEN
    ALTER TABLE public."RegionalProgramProvince" ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS system_scope ON public."RegionalProgramProvince";
    CREATE POLICY system_scope ON public."RegionalProgramProvince"
      USING ((SELECT public.system_scope_open('"RegionalProgramProvince"'::regclass)))
      WITH CHECK ((SELECT public.system_scope_open('"RegionalProgramProvince"'::regclass)));
  END IF;
END $$;

-- PublicLead (NG-175, SEC NG-170 O-1): the contact request of an anonymous readiness visitor
-- (name, e-mail, organisation, routedTenantId). No tenant; until NG-175 it had no RLS and a
-- tenant session read every row. RLS ON + FORCE, one policy system_scope: fabrika_app reaches
-- it only inside withSystemScope ('public-intake' form, 'platform-admin' lists,
-- 'cross-tenant-job' forwarder and purge). FORCE holds the policy on the owner too (the owner
-- path of system_scope_open still needs app.system_scope = 'on', which apply-migrations.sh sets).
-- See prisma/migrations/public-lead-rls.sql. Guarded like the blocks above.
DO $$
BEGIN
  IF to_regclass('public."PublicLead"') IS NOT NULL THEN
    ALTER TABLE public."PublicLead" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public."PublicLead" FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS system_scope ON public."PublicLead";
    CREATE POLICY system_scope ON public."PublicLead"
      USING ((SELECT public.system_scope_open('"PublicLead"'::regclass)))
      WITH CHECK ((SELECT public.system_scope_open('"PublicLead"'::regclass)));
  END IF;
END $$;

-- NG-243 (NG-9 review Ö-1): the anonymous intake tables are append-only for the purposes the
-- anonymous visitor's request runs under. CookieConsentRecord ('cookie-consent'), PublicLead,
-- ExpertPreRegAttempt and ExpertPreRegistration ('public-intake') carry the one policy
-- system_scope above, which is FOR ALL: until NG-243 a sealed intake scope could also UPDATE
-- and DELETE their rows (rewrite a consent record, erase a lead, reset the per-IP counter).
-- Two RESTRICTIVE policies per table close that. Restrictive policies AND with the permissive
-- system_scope, so they can only shut, never open: under 'public-intake' or 'cookie-consent'
-- an UPDATE or DELETE touches 0 rows (no error, like any row RLS hides). SELECT and INSERT are
-- untouched (the forms count and insert). Every other purpose and the owner path have no
-- intake purpose, so platform-admin (consoles), cross-tenant-job (lead forwarder, the three
-- retention purges: withSystemScope('cross-tenant-job', ...) in src/lib/*retention*.ts and
-- src/lib/leads/public-lead.ts) and apply-migrations.sh keep UPDATE and DELETE.
-- One exception, the smallest the forms themselves write (git grep, NG-243 report):
--   * ExpertPreRegAttempt: rows older than 24 hours may be deleted. register.ts drops attempts
--     older than ATTEMPT_RETENTION_MS (src/lib/expert-prereg/server/constants.ts, 24 h) before it
--     counts; a recent attempt cannot be deleted, so the per-IP window cannot be emptied. If the
--     constant goes below 24 h the cleanup simply leaves the rows between it and 24 h for later.
-- NG-392 (sec-gnd B-2, PR #465): ExpertPreRegistration has no exception any more. Until NG-392 a
-- PENDING row (status 'pending', "emailVerifiedAt" NULL) stayed open to UPDATE and DELETE under the
-- intake purposes, so an intake caller that knew a pending row's id could verify, rewrite or
-- delete it (live probe: UPDATE 1, DELETE 1). The three writes the forms make on a pending row
-- now run in SECURITY DEFINER functions (prisma/migrations/expert-prereg-token-writes.sql):
-- expert_prereg_verify and expert_prereg_rollback touch only the row whose "verifyTokenHash" is
-- sha256 of the raw token they are given (the stored hash, readable under SELECT, is not a key),
-- expert_prereg_reissue only the pending row with that id AND e-mail, and only its link columns.
-- Their owner bypasses RLS (the table is ENABLE, not FORCE), so these policies do not bind them;
-- each returns 0 unless the transaction holds a sealed 'public-intake' scope (system_scope_sealed(),
-- sec-gnd K2-1 on PR #468).
-- Remaining risk (sec-gnd K1-1 on PR #468, accepted by the owner 2026-11-28): the application, not
-- the database, makes the token and sends the mail. Someone who can run SQL inside 'public-intake'
-- can read a pending row's id and e-mail, re-issue it with a token of their own
-- (expert_prereg_reissue), then verify or delete it with that token (expert_prereg_verify /
-- expert_prereg_rollback). NG-392 closes arbitrary column writes in one statement, any change to the
-- profile or consents, and any reach into verified or disabled rows; it does not close that chain
-- (measured as a known value in tests/public-intake-append-only.live.test.ts, P3/P4).
-- The purpose test is an InitPlan ((SELECT ...)): evaluated once per statement. The purpose is
-- bound by the seal (NG-187), so setting the GUC to another purpose does not lift this: it
-- breaks the seal and system_scope opens nothing. Mirrored in
-- prisma/migrations/expert-prereg-token-writes.sql (NG-392; prisma/migrations/intake-append-only.sql
-- holds the NG-243 version with the pending exception, which that later file replaces). The NG-183
-- block below keeps these two names on these four tables; scripts/check-rls-live.ts
-- (SYSTEM_SCOPE_ALLOWED_EXTRA) compares them with this file.
DO $$
BEGIN
  IF to_regclass('public."CookieConsentRecord"') IS NOT NULL THEN
    DROP POLICY IF EXISTS intake_no_update ON public."CookieConsentRecord";
    CREATE POLICY intake_no_update ON public."CookieConsentRecord" AS RESTRICTIVE FOR UPDATE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')))
      WITH CHECK (true);
    DROP POLICY IF EXISTS intake_no_delete ON public."CookieConsentRecord";
    CREATE POLICY intake_no_delete ON public."CookieConsentRecord" AS RESTRICTIVE FOR DELETE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')));
  END IF;
  IF to_regclass('public."PublicLead"') IS NOT NULL THEN
    DROP POLICY IF EXISTS intake_no_update ON public."PublicLead";
    CREATE POLICY intake_no_update ON public."PublicLead" AS RESTRICTIVE FOR UPDATE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')))
      WITH CHECK (true);
    DROP POLICY IF EXISTS intake_no_delete ON public."PublicLead";
    CREATE POLICY intake_no_delete ON public."PublicLead" AS RESTRICTIVE FOR DELETE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')));
  END IF;
  IF to_regclass('public."ExpertPreRegAttempt"') IS NOT NULL THEN
    DROP POLICY IF EXISTS intake_no_update ON public."ExpertPreRegAttempt";
    CREATE POLICY intake_no_update ON public."ExpertPreRegAttempt" AS RESTRICTIVE FOR UPDATE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')))
      WITH CHECK (true);
    DROP POLICY IF EXISTS intake_no_delete ON public."ExpertPreRegAttempt";
    CREATE POLICY intake_no_delete ON public."ExpertPreRegAttempt" AS RESTRICTIVE FOR DELETE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent'))
             OR "createdAt" < now() - interval '24 hours');
  END IF;
  IF to_regclass('public."ExpertPreRegistration"') IS NOT NULL THEN
    DROP POLICY IF EXISTS intake_no_update ON public."ExpertPreRegistration";
    CREATE POLICY intake_no_update ON public."ExpertPreRegistration" AS RESTRICTIVE FOR UPDATE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')))
      WITH CHECK (true);
    DROP POLICY IF EXISTS intake_no_delete ON public."ExpertPreRegistration";
    CREATE POLICY intake_no_delete ON public."ExpertPreRegistration" AS RESTRICTIVE FOR DELETE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')));
  END IF;
END $$;

-- NG-407 (sec-gnd NG-398 K3-d): the read-only purposes on ExpertPreRegistration. system_scope opens
-- the table FOR ALL under 'platform-admin' (the /admin list, admin.ts) and 'platform-aggregate' (the
-- founder seat count, seats.ts), and both only read it; until NG-407 a sealed scope of either purpose
-- could also INSERT a row, UPDATE any column (link hash, …Prev columns, status, consents) or DELETE it,
-- which no code path does. These three RESTRICTIVE policies AND with system_scope and refuse every
-- write under those two purposes; reads are untouched. The writers keep their purposes:
-- 'public-intake' inserts (register.ts; its UPDATE/DELETE go through the DEFINER functions of
-- expert-prereg-token-writes.sql, which do not bind to policies) and 'cross-tenant-job' deletes and
-- clears (retention.ts). Mirrored byte for byte in prisma/migrations/expert-prereg-read-only-purposes.sql.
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

-- NG-432 (S2 of NG-61 decision 4): expert_self. The database half of "an expert reads only what is
-- assigned to them". withTenantOn sets app.user_id beside app.tenant_id (src/lib/db.ts). When that
-- user is an EXPERT member of the current tenant, these RESTRICTIVE policies AND with
-- tenant_isolation and keep only:
--   ExpertAssignment  the expert's own rows (live or revoked: its own history);
--   Opportunity       opportunities with a live opportunity seat of that expert;
--   Proposal          the proposal of such an opportunity.
-- Every other session is untouched: app.user_id empty (jobs, system scope, anything that does not
-- name a user) or a user whose membership here is not EXPERT makes the first operand true, so the
-- policy adds nothing. Restrictive policies can only remove rows, so tenant isolation is never
-- loosened. The expert test is uncorrelated (a sub-SELECT on current_setting only), so Postgres
-- runs it once per statement as an InitPlan; the row half rides ExpertAssignment's
-- (tenantId, opportunityId) and (tenantId, userId) indexes.
-- app.user_id is a placeholder setting like app.tenant_id: the app role can set it to anything,
-- including ''. This is a guard against a missing application check (isAssigned,
-- passesExpertOpportunityGate), not against SQL injection, which could clear it.
-- Mirrored byte for byte in prisma/migrations/add-expert-self-rls.sql; rollback in its .down.sql.
DO $$
BEGIN
  IF to_regclass('public."ExpertAssignment"') IS NOT NULL
     AND to_regclass('public."Opportunity"') IS NOT NULL
     AND to_regclass('public."Proposal"') IS NOT NULL THEN
    DROP POLICY IF EXISTS expert_self ON public."ExpertAssignment";
    CREATE POLICY expert_self ON public."ExpertAssignment" AS RESTRICTIVE FOR ALL
      USING ((SELECT NOT EXISTS (SELECT 1 FROM public."Membership" m
                                  WHERE m."tenantId" = current_setting('app.tenant_id', true)
                                    AND m."userId" = nullif(current_setting('app.user_id', true), '')
                                    AND m.role = 'EXPERT'))
             OR "userId" = current_setting('app.user_id', true))
      WITH CHECK ((SELECT NOT EXISTS (SELECT 1 FROM public."Membership" m
                                       WHERE m."tenantId" = current_setting('app.tenant_id', true)
                                         AND m."userId" = nullif(current_setting('app.user_id', true), '')
                                         AND m.role = 'EXPERT'))
                  OR "userId" = current_setting('app.user_id', true));
    DROP POLICY IF EXISTS expert_self ON public."Opportunity";
    CREATE POLICY expert_self ON public."Opportunity" AS RESTRICTIVE FOR ALL
      USING ((SELECT NOT EXISTS (SELECT 1 FROM public."Membership" m
                                  WHERE m."tenantId" = current_setting('app.tenant_id', true)
                                    AND m."userId" = nullif(current_setting('app.user_id', true), '')
                                    AND m.role = 'EXPERT'))
             OR EXISTS (SELECT 1 FROM public."ExpertAssignment" ea
                         WHERE ea."tenantId" = "Opportunity"."tenantId"
                           AND ea."opportunityId" = "Opportunity"."id"
                           AND ea."userId" = current_setting('app.user_id', true)
                           AND ea."revokedAt" IS NULL));
    DROP POLICY IF EXISTS expert_self ON public."Proposal";
    CREATE POLICY expert_self ON public."Proposal" AS RESTRICTIVE FOR ALL
      USING ((SELECT NOT EXISTS (SELECT 1 FROM public."Membership" m
                                  WHERE m."tenantId" = current_setting('app.tenant_id', true)
                                    AND m."userId" = nullif(current_setting('app.user_id', true), '')
                                    AND m.role = 'EXPERT'))
             OR EXISTS (SELECT 1 FROM public."ExpertAssignment" ea
                         WHERE ea."tenantId" = "Proposal"."tenantId"
                           AND ea."opportunityId" = "Proposal"."opportunityId"
                           AND ea."userId" = current_setting('app.user_id', true)
                           AND ea."revokedAt" IS NULL));
  END IF;
END $$;

-- NG-183 (NG-175 review Düşük-1): on the system_scope tables above (system_scope policy,
-- no tenant policy) system_scope is the ONLY policy. Policies are permissive and OR
-- together, so a stray one — even FOR SELECT USING (true) — would open the personal data
-- that system_scope keeps shut. The blocks above only replace system_scope itself; this
-- drops every other policy on those tables, so `pnpm db:rls` restores the set to
-- {system_scope}. Tenant tables are not touched. `pnpm rls:verify` fails on the same set.
-- No exception any more: NG-52's expert_directory policy on ExpertPreRegistration was
-- replaced by the view "ExpertDirectoryEntry" (NG-188), so a policy of that name is now
-- dropped like any other stray one.
-- NG-243: the one named exception is the pair of RESTRICTIVE intake_no_update / intake_no_delete
-- policies on the four intake tables (block above, which has just re-created them). Restrictive
-- policies AND with system_scope, so they can only shut rows, never open them; a PERMISSIVE policy
-- of the same name, or the same name on another table, is still dropped as stray.
-- NG-407: the second named exception is the RESTRICTIVE read_only_no_insert / _update / _delete trio
-- on ExpertPreRegistration (block above), under the same rule.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.tablename, p.policyname
      FROM pg_policies p
     WHERE p.schemaname = 'public'
       AND p.policyname <> 'system_scope'
       AND NOT (p.permissive = 'RESTRICTIVE'
                AND p.policyname IN ('intake_no_update', 'intake_no_delete')
                AND p.tablename IN ('CookieConsentRecord', 'PublicLead', 'ExpertPreRegAttempt', 'ExpertPreRegistration'))
       AND NOT (p.permissive = 'RESTRICTIVE'
                AND p.policyname IN ('read_only_no_insert', 'read_only_no_update', 'read_only_no_delete')
                AND p.tablename IN ('ExpertPreRegistration'))
       AND p.tablename IN (
             SELECT tablename FROM pg_policies WHERE schemaname = 'public' AND policyname = 'system_scope'
             EXCEPT
             SELECT tablename FROM pg_policies
              WHERE schemaname = 'public' AND policyname IN ('tenant_isolation', 'tenant_or_shared'))
  LOOP
    RAISE NOTICE 'db:rls: dropping stray policy % on system_scope table %', r.policyname, r.tablename;
    EXECUTE format('DROP POLICY %I ON public.%I', r.policyname, r.tablename);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- NG-126 (R-d): the identity tables are written only inside a sealed system scope.
--
-- "User" and "Account" have no tenantId, so they are policy-less with RLS off (block near the
-- top of this file): any session of the app role could INSERT an "Account" row linking a stranger's
-- Google sub to any user, or UPDATE "User".email and take the account over by sign-in. A statement
-- trigger closes that with the mechanism the rest of this file already uses, nothing new:
--
--   * the table owner passes, exactly as in system_scope_open(): it can DISABLE the trigger
--     anyway, so stopping it buys nothing. That is the seed, scripts/apply-migrations.sh, the
--     SECURITY DEFINER functions, and the local `fabrika` role every test and seed runs as.
--   * anyone else passes only in a SEALED system scope (enter_system_scope(), checked by
--     system_scope_sealed(); a plain SET app.system_scope = 'on' has no seal) whose purpose is one
--     of the three that write identity rows: 'subject-scoped' (sign-in, registration, the data
--     subject's own deletion), 'cross-tenant-job' (the stale-relationship digest claim),
--     'platform-admin'. The read-only and intake purposes cannot write them.
--
-- In code: withSystemScope (src/lib/system-scope.ts) at every write site, and createIdentityUserIn (NG-529 C) for the three registrations that call identity_create_user;
-- `pnpm rls:bypass-check` CHECK D counts them. FOR EACH STATEMENT, so the cost is one check
-- per statement whatever the row count; TRUNCATE included. Re-runnable: CREATE OR REPLACE +
-- DROP TRIGGER IF EXISTS. Trigger functions are not EXECUTE-checked when fired, so PUBLIC
-- loses EXECUTE on it (nobody needs to call it by hand).
CREATE OR REPLACE FUNCTION public.identity_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $fn$
BEGIN
  IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN
    RETURN NULL;
  END IF;
  IF coalesce(current_setting('app.system_scope', true) = 'on', false)
     AND public.system_scope_sealed()
     AND coalesce(current_setting('app.system_scope_purpose', true), '')
           IN ('subject-scoped', 'cross-tenant-job', 'platform-admin') THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION '% on "%" refused: identity tables are written only inside a sealed system scope (NG-126)',
    TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

REVOKE ALL ON FUNCTION public.identity_write_guard() FROM PUBLIC;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['User', 'Account'] LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS identity_write_guard ON public.%I', t);
      EXECUTE format('CREATE TRIGGER identity_write_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.%I '
                     'FOR EACH STATEMENT EXECUTE FUNCTION public.identity_write_guard()', t);
    END IF;
  END LOOP;
END $$;

-- No function of this schema is callable through Supabase's Data API roles
-- (TASK-MUOG51GJ3PUOG R-S2, crw2-fb Ö-2). The policies above call
-- system_scope_open/system_scope_sealed as the querying role, and the pricing
-- page calls lifetime_licence_count() as fabrika_app: PUBLIC loses EXECUTE on
-- the three and fabrika_app gets it by name. `anon`/`authenticated` exist only
-- on Supabase, whose default privileges for `postgres` grant them EXECUTE on
-- every new function; revoked here from every function the running role owns
-- in public. Mirrored in prisma/migrations/revoke-api-role-function-execute.sql
-- (same block; the chain runs before this file, when system_scope_* may not
-- exist yet). `pnpm rls:verify` fails while any of them is still callable.
DO $$
DECLARE
  f regprocedure;
  r text;
BEGIN
  -- 1. The three without a PUBLIC revoke: PUBLIC out, the app role in by name.
  --    close_own_province_routes (NG-222, add-close-own-province-routes.sql) is re-asserted here
  --    too: its migration revokes PUBLIC itself, but it is a SECURITY DEFINER writer, so every
  --    db:rls run puts its grant back to "fabrika_app only" (rls:verify checks it).
  FOR f IN
    SELECT p.oid::regprocedure
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN ('lifetime_licence_count', 'system_scope_sealed', 'system_scope_open', 'close_own_province_routes', 'first_contact_purge', 'rate_limit_window_purge')
       AND pg_has_role(current_user, p.proowner, 'USAGE')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO fabrika_app', f);
    END IF;
    -- ADR-0013: the policy predicates run as the querying role, so the system role needs them too.
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_system') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO fabrika_system', f);
    END IF;
  END LOOP;

  -- 2. Supabase's API roles: nothing this role owns in public.
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    FOR f IN
      SELECT p.oid::regprocedure
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND pg_has_role(current_user, p.proowner, 'USAGE')
         AND NOT EXISTS (SELECT 1 FROM pg_depend d
                          WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, r);
    END LOOP;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- NG-529 (ADR-0013 option C): the one identity write the app role may request.
--
-- The app role (fabrika_app) used to write "User" through withSystemScopeIn, which called
-- enter_system_scope in the caller's transaction and was refused for that role (42501). The
-- three registrations that need the new user to stay in one transaction with its tenant and
-- consent rows now call this function instead, inside that same transaction.
--
--   * Owner: fabrika_system, the one role that may seal (ADR-0013). SECURITY DEFINER, search_path
--     pinned, so the body runs as that role and cannot be re-pointed by the caller.
--   * Seal for THIS statement only: it seals purpose 'subject-scoped' itself, inserts, then writes
--     back the three settings the caller's transaction had. No seal and no flag survives the call,
--     so the tenant scope the caller holds is unchanged afterwards (tests/identity-create-user.live.test.ts).
--   * Input checks are the only guard on the values: e-mail shape and length, name without control
--     characters, image as https URL, locale from the two shipped locales. A failed check raises and
--     writes nothing. The mutation test (tests/identity-create-user.live.test.ts) proves the checks bite.
--   * What it can NOT do, by construction: set isPlatformAdmin (no parameter; the superadmin is
--     promoted in a separate platform-admin scope), update or delete an existing row, touch
--     "Account", or return a seal. It returns the new row's id and nothing else.
--   * EXECUTE: fabrika_app only (PUBLIC revoked). Granted only when fabrika_system exists, so on a
--     database without the role the call fails closed (42501) rather than running as the owner.
--
-- Known residual (ADR-0013 §injection): an injection under fabrika_app can call this function with any
-- valid e-mail address and create a "User" row for it. It cannot take over an existing row or link an
-- Account, but a pre-created row for someone else's address is a squatting risk, see the ADR.
CREATE OR REPLACE FUNCTION public.identity_create_user(
  p_email          text,
  p_name           text,
  p_image          text,
  p_email_verified timestamptz,
  p_locale         text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_id      text;
  v_flag    text := coalesce(current_setting('app.system_scope', true), '');
  v_purpose text := coalesce(current_setting('app.system_scope_purpose', true), '');
  v_token   text := coalesce(current_setting('app.system_scope_token', true), '');
BEGIN
  IF p_email IS NULL
     OR length(p_email) NOT BETWEEN 3 AND 254
     OR p_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' THEN
    RAISE EXCEPTION 'identity_create_user: e-mail is not a valid address'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_name IS NOT NULL AND (length(p_name) > 200 OR p_name ~ '[[:cntrl:]]') THEN
    RAISE EXCEPTION 'identity_create_user: name is too long or contains control characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_image IS NOT NULL AND (length(p_image) > 2048 OR p_image !~ '^https://[^[:space:]]+$') THEN
    RAISE EXCEPTION 'identity_create_user: image must be an https URL'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_locale IS NOT NULL AND p_locale NOT IN ('tr', 'en') THEN
    RAISE EXCEPTION 'identity_create_user: locale % is not supported', p_locale
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- NG-529 Ö-1: emailVerified is caller-supplied. Only NULL or a sign-in-time value is accepted (the one caller,
  -- createIdentityUserIn, passes now() for a Google-verified address and NULL otherwise, NG-587); a back-dated or far-future stamp is refused. An injected session can still stamp now():
  -- closing that needs a trusted provider step (ADR-0013 §8).
  IF p_email_verified IS NOT NULL
     AND (p_email_verified < now() - interval '10 minutes' OR p_email_verified > now() + interval '1 minute') THEN
    RAISE EXCEPTION 'identity_create_user: emailVerified must be NULL or a sign-in-time value'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The seal for this call's own purpose, is_local => true: it ends with the transaction and is
  -- written back below, so the caller's transaction is not sealed after the call returns.
  PERFORM set_config('app.system_scope_token', fabrika_private.system_scope_seal('subject-scoped'), true);
  PERFORM set_config('app.system_scope', 'on', true);
  PERFORM set_config('app.system_scope_purpose', 'subject-scoped', true);

  v_id := 'u' || replace(gen_random_uuid()::text, '-', '');
  INSERT INTO public."User" (id, email, "emailVerified", image, name, locale, "createdAt", "updatedAt")
    VALUES (v_id, p_email, p_email_verified, p_image, p_name, coalesce(p_locale, 'tr'), now(), now());

  PERFORM set_config('app.system_scope', v_flag, true);
  PERFORM set_config('app.system_scope_purpose', v_purpose, true);
  PERFORM set_config('app.system_scope_token', v_token, true);
  RETURN v_id;
END
$fn$;

COMMENT ON FUNCTION public.identity_create_user(text, text, text, timestamptz, text) IS
  'NG-529 (ADR-0013 C): inserts one "User" row for a registration inside the caller''s transaction. Owner fabrika_system; seals subject-scoped for this INSERT only and restores the caller''s scope settings. Validates e-mail, name, image, locale and emailVerified (NULL or within 10 minutes back / 1 minute ahead of now()). Cannot set isPlatformAdmin, update or link rows, or return a seal. EXECUTE: fabrika_app only.';

REVOKE ALL ON FUNCTION public.identity_create_user(text, text, text, timestamptz, text) FROM PUBLIC;

DO $$
DECLARE
  -- A non-superuser may hand a function to a role only when that role can CREATE in the schema.
  -- fabrika_system does not get CREATE on public for good: it is granted and revoked again inside
  -- this one block (one transaction), so no other session ever sees it. The caller must also be a
  -- member of fabrika_system: prisma/rls-system-role.sql step 4 (pnpm db:rls-role) makes the
  -- schema owner one. Without it this ALTER fails and db:rls stops, loudly (NG-529).
  transient_create boolean := false;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_system') THEN
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
       AND (SELECT proowner FROM pg_proc WHERE oid = 'public.identity_create_user(text, text, text, timestamptz, text)'::regprocedure)
           <> 'fabrika_system'::regrole
       AND NOT has_schema_privilege('fabrika_system', 'public', 'CREATE') THEN
      EXECUTE 'GRANT CREATE ON SCHEMA public TO fabrika_system';
      transient_create := true;
    END IF;
    EXECUTE 'ALTER FUNCTION public.identity_create_user(text, text, text, timestamptz, text) OWNER TO fabrika_system';
    IF transient_create THEN
      EXECUTE 'REVOKE CREATE ON SCHEMA public FROM fabrika_system';
    END IF;
    EXECUTE 'GRANT USAGE ON SCHEMA fabrika_private TO fabrika_system';
    EXECUTE 'GRANT EXECUTE ON FUNCTION fabrika_private.system_scope_seal(text) TO fabrika_system';
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION public.identity_create_user(text, text, text, timestamptz, text) TO fabrika_app';
    END IF;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- NG-571: PUBLIC holds EXECUTE on none of our functions, whichever roles exist.
--
-- PostgreSQL grants EXECUTE to PUBLIC on every new function. The anon/authenticated loop above does
-- nothing on a database without those roles (live DB-2), so a migration that forgot its own REVOKE
-- stayed open to every login role, fabrika_jobs included. This runs last, after every function in
-- this file exists, and covers the migrations' functions too (they run before db:rls).
--
-- It grants nothing: a function the app calls must name its role in its own file, otherwise the call
-- fails closed (42501). Extension members are skipped: pgvector's functions are SECURITY INVOKER,
-- read no table, and fabrika_app uses `<=>` / `::vector` through their PUBLIC grant.
-- Only functions the running role owns. Idempotent: it touches only functions PUBLIC still holds.
-- Checked by `pnpm rls:verify` (scripts/public-execute.ts).
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('public', 'fabrika_private')
       AND pg_has_role(current_user, p.proowner, 'USAGE')
       AND EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                    WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d
                        WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('REVOKE ALL ON ROUTINE %s FROM PUBLIC', f);
  END LOOP;
END $$;
