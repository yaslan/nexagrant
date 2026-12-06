-- ─────────────────────────────────────────────────────────────────────────────
-- add-expert-self-rls.sql — NG-432 (Uzman rolü, S2: database-level narrowing)
--
-- Purpose: three RESTRICTIVE policies named expert_self, on "ExpertAssignment", "Opportunity" and
-- "Proposal". They read the new transaction setting app.user_id (set by withTenantOn beside
-- app.tenant_id, src/lib/db.ts) and narrow an EXPERT member of the current tenant to its own
-- assignment rows and to the opportunities (and their proposals) it holds a live seat on. Any other
-- session (no app.user_id, or a user who is not EXPERT in this tenant) is not affected. S1 kept this
-- narrowing in the app layer only (isAssigned, add-expert-assignment.sql header, decision 4).
--
-- RLS: restrictive policies AND with tenant_isolation; they can only remove rows, so tenant
-- isolation is not loosened. No new table, no new column, no function, no grant.
-- Order: after add-expert-assignment.sql (needs "ExpertAssignment" and Role 'EXPERT').
--
-- Idempotency: DROP POLICY IF EXISTS then CREATE, inside a to_regclass guard. A second run changes
-- nothing. The block below is the one in prisma/rls.sql, byte for byte (tests/expert-self-rls.test.ts).
-- Purely ADDITIVE: no row or column is touched.
-- Rollback: prisma/migrations/add-expert-self-rls.down.sql (drops the three policies; the app-layer
-- checks keep working on their own, as in S1).
-- ─────────────────────────────────────────────────────────────────────────────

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
