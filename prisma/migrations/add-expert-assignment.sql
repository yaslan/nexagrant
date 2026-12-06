-- ─────────────────────────────────────────────────────────────────────────────
-- add-expert-assignment.sql — NG-61 (Uzman rolü, S1)
--
-- Purpose: one new tenant table, "ExpertAssignment": which EXPERT member of a tenant is seated
-- on which shared Call (callId) or which tenant Opportunity (opportunityId). Exactly one of the
-- two is set. A row with a callId can also carry the call eligibility decision
-- (eligibilityDecision APPROVED | REJECTED), only when the tenant setting is on.
-- Also one additive column: TenantProfile.expertEligibilityApprovalEnabled (default off, K-patron
-- 04.12.2026 decision 3).
--
-- RLS: strict tenant_isolation in the wording of prisma/rls.sql, in this same file, so applying it
-- alone leaves no window without a policy (scripts/rls-migrations.ts). Per-user narrowing (a
-- user sees only the rows assigned to them) is in the app layer (isAssigned), not in the database:
-- S1 decision 4 (app.user_id does not exist; DB-level protection is card NG-432, S2).
-- Integrity: (opportunityId, tenantId) → Opportunity(id, tenantId) keeps a row inside its tenant;
-- an FK check does not go through RLS. The Call FK is ON DELETE RESTRICT: a shared Call that
-- still has assignment or decision rows in any tenant cannot be deleted (revoke/export first).
--
-- Idempotency: table/indexes IF NOT EXISTS, FKs and CHECKs guarded by pg_constraint, the column
-- ADD COLUMN IF NOT EXISTS, policy DROP-then-CREATE. A second run, or a run after
-- `prisma db push`, changes nothing. Purely ADDITIVE: no existing row or column is touched.
-- Rollback: prisma/migrations/add-expert-assignment.down.sql (refuses while rows exist).
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS "ExpertAssignment" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "callId" TEXT,
    "opportunityId" TEXT,
    "assignedById" TEXT,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,
    "eligibilityDecision" TEXT,
    "eligibilityDecidedAt" TIMESTAMP(3),
    "eligibilityNote" TEXT,

    CONSTRAINT "ExpertAssignment_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "TenantProfile" ADD COLUMN IF NOT EXISTS "expertEligibilityApprovalEnabled" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "ExpertAssignment_tenantId_userId_idx" ON "ExpertAssignment"("tenantId", "userId");
CREATE INDEX IF NOT EXISTS "ExpertAssignment_tenantId_callId_idx" ON "ExpertAssignment"("tenantId", "callId");
CREATE INDEX IF NOT EXISTS "ExpertAssignment_tenantId_opportunityId_idx" ON "ExpertAssignment"("tenantId", "opportunityId");
-- One live seat per expert per target. A revoked row is history and does not block a new seat.
CREATE UNIQUE INDEX IF NOT EXISTS "ExpertAssignment_live_call_key" ON "ExpertAssignment"("tenantId", "userId", "callId")
  WHERE "revokedAt" IS NULL AND "callId" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "ExpertAssignment_live_opportunity_key" ON "ExpertAssignment"("tenantId", "userId", "opportunityId")
  WHERE "revokedAt" IS NULL AND "opportunityId" IS NOT NULL;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExpertAssignment_tenantId_fkey') THEN
    ALTER TABLE "ExpertAssignment" ADD CONSTRAINT "ExpertAssignment_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExpertAssignment_userId_fkey') THEN
    ALTER TABLE "ExpertAssignment" ADD CONSTRAINT "ExpertAssignment_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  -- RESTRICT, not CASCADE (CRW-NG D1): Call is shared by every tenant and an FK action bypasses
  -- RLS, so a cascade would drop all tenants' seats and eligibility decisions with the call. A
  -- database that ran the first draft of this file (CASCADE) is brought to RESTRICT here; that
  -- swap only touches the constraint, never a row.
  IF EXISTS (SELECT 1 FROM pg_constraint
             WHERE conname = 'ExpertAssignment_callId_fkey' AND confdeltype <> 'r') THEN
    ALTER TABLE "ExpertAssignment" DROP CONSTRAINT "ExpertAssignment_callId_fkey";
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExpertAssignment_callId_fkey') THEN
    ALTER TABLE "ExpertAssignment" ADD CONSTRAINT "ExpertAssignment_callId_fkey"
      FOREIGN KEY ("callId") REFERENCES "Call"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExpertAssignment_opportunityId_tenantId_fkey') THEN
    ALTER TABLE "ExpertAssignment" ADD CONSTRAINT "ExpertAssignment_opportunityId_tenantId_fkey"
      FOREIGN KEY ("opportunityId", "tenantId") REFERENCES "Opportunity"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  -- Exactly one target per row.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExpertAssignment_one_target_check') THEN
    ALTER TABLE "ExpertAssignment" ADD CONSTRAINT "ExpertAssignment_one_target_check"
      CHECK (num_nonnulls("callId", "opportunityId") = 1);
  END IF;
  -- The decision is a call decision only, and only the two values.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExpertAssignment_eligibility_check') THEN
    ALTER TABLE "ExpertAssignment" ADD CONSTRAINT "ExpertAssignment_eligibility_check"
      CHECK ("eligibilityDecision" IS NULL
             OR ("eligibilityDecision" IN ('APPROVED', 'REJECTED') AND "callId" IS NOT NULL));
  END IF;
END $$;

-- ── RLS (byte-identical to prisma/rls.sql) ──
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ExpertAssignment'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING ("tenantId" = current_setting('app.tenant_id', true))
      WITH CHECK ("tenantId" = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END $$;
