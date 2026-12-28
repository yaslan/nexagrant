-- ─────────────────────────────────────────────────────────────────────────────
-- add-call-fit-check.sql — NG-629 (M0 Call Fit, monthly check allowance)
--
-- Purpose: "CallFitCheck" — one row per call whose reasoned fit result a tenant opened in one
-- Istanbul month. The allowance (NgPlanFeature eligibility_check: 3 on ng-free, none on paid
-- plans) counts these rows under a per-tenant lock (src/lib/billing/nexagrant/usage.ts).
-- The unique key (tenant, month, call) makes opening the same call again in the month free.
-- "topicIdentifier" is not a foreign key: a call that leaves the catalogue keeps its check.
--
-- Additive: one new table, no existing row or column is touched.
--
-- RLS: strict tenant_isolation, byte-identical to the prisma/rls.sql loop, in this same file so
-- applying it alone leaves no window without a policy (scripts/rls-migrations.ts).
--
-- Idempotency: table/index IF NOT EXISTS, FK guarded by pg_constraint, policy DROP-then-CREATE.
-- A second run, or a run after `prisma db push`, changes nothing.
-- Rollback: prisma/migrations/add-call-fit-check.down.sql.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS "CallFitCheck" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "monthStart" TIMESTAMP(3) NOT NULL,
    "topicIdentifier" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CallFitCheck_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "CallFitCheck_tenantId_monthStart_topicIdentifier_key"
  ON "CallFitCheck"("tenantId", "monthStart", "topicIdentifier");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CallFitCheck_tenantId_fkey') THEN
    ALTER TABLE "CallFitCheck" ADD CONSTRAINT "CallFitCheck_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
  END IF;
END $$;

-- ── RLS (byte-identical to prisma/rls.sql) ──
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['CallFitCheck'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING ("tenantId" = current_setting('app.tenant_id', true))
      WITH CHECK ("tenantId" = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END $$;

-- Default privileges reach only roles that existed when rls-app-role.sql last
-- ran (same reasoning as add-notification.sql).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "CallFitCheck" TO fabrika_app;
  END IF;
END $$;
