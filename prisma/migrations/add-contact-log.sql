-- ─────────────────────────────────────────────────────────────────────────────
-- add-contact-log.sql — NG-56 / TASK-MW2SUGFWUOUHK (BE-15, spec §17.3)
--
-- Purpose: the contact log of an opportunity, nothing else.
--   • ContactLog — one row per contact made on an opportunity: channel, optional person
--                  (LeadContact), short summary, when, who wrote it. Append-only; the one
--                  writer is src/lib/contact-log/records.ts (recordContactLog).
--
-- Rule enforced by the writer, not by this file: a row that names a person is person-data
-- processing, so it is written only when the opportunity has an APPLY decision in DecisionLog and
-- is not WITHDRAWN. Rows without a person (organisation-level) need no decision.
--
-- Integrity: RLS checks a row's own tenantId, a foreign key check does not go through RLS, so
--   • (opportunityId, tenantId) → Opportunity (id, tenantId)   — always set;
--   • (leadContactId, tenantId) → LeadContact (id, tenantId)    — MATCH SIMPLE: skipped when
--     leadContactId is NULL, so an organisation-level row is accepted.
-- Both unique indexes already exist (add-org-readiness-tables.sql, add-m18-client-pipeline.sql);
-- repeated IF NOT EXISTS here so this file does not depend on the order it runs in.
--
-- Deletion: ContactLog goes with its tenant and its opportunity (CASCADE) and with its person
-- (LeadContact delete → CASCADE on the composite FK). A user's erasure nulls createdById; the
-- contact row stays.
--
-- Policy: strict tenant_isolation, the wording of prisma/rls.sql, applied here too so this file
-- alone leaves no window without a policy.
--
-- Idempotency: enum type guarded by duplicate_object, table/indexes IF NOT EXISTS, FKs guarded by
-- pg_constraint, policy DROP-then-CREATE. A second run, or a run after `prisma db push`, changes
-- nothing. Names are Prisma's own. Purely ADDITIVE: no existing table, column or row is touched.
-- Rollback: prisma/migrations/add-contact-log.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

DO $$ BEGIN
  CREATE TYPE "ContactChannel" AS ENUM ('EMAIL', 'PHONE', 'MEETING', 'OTHER');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "Opportunity_id_tenantId_key" ON "Opportunity"("id", "tenantId");
CREATE UNIQUE INDEX IF NOT EXISTS "LeadContact_id_tenantId_key" ON "LeadContact"("id", "tenantId");

CREATE TABLE IF NOT EXISTS "ContactLog" (
  "id"            TEXT NOT NULL,
  "tenantId"      TEXT NOT NULL,
  "opportunityId" TEXT NOT NULL,
  "channel"       "ContactChannel" NOT NULL,
  "leadContactId" TEXT,
  "summary"       TEXT NOT NULL,
  "contactedAt"   TIMESTAMP(3) NOT NULL,
  "createdById"   TEXT,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ContactLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ContactLog_tenantId_opportunityId_contactedAt_idx" ON "ContactLog"("tenantId", "opportunityId", "contactedAt");
CREATE INDEX IF NOT EXISTS "ContactLog_tenantId_leadContactId_idx" ON "ContactLog"("tenantId", "leadContactId");
CREATE INDEX IF NOT EXISTS "ContactLog_createdById_idx" ON "ContactLog"("createdById");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ContactLog_tenantId_fkey') THEN
    ALTER TABLE "ContactLog" ADD CONSTRAINT "ContactLog_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ContactLog_opportunityId_tenantId_fkey') THEN
    ALTER TABLE "ContactLog" ADD CONSTRAINT "ContactLog_opportunityId_tenantId_fkey"
      FOREIGN KEY ("opportunityId", "tenantId") REFERENCES "Opportunity"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ContactLog_leadContactId_tenantId_fkey') THEN
    ALTER TABLE "ContactLog" ADD CONSTRAINT "ContactLog_leadContactId_tenantId_fkey"
      FOREIGN KEY ("leadContactId", "tenantId") REFERENCES "LeadContact"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ContactLog_createdById_fkey') THEN
    ALTER TABLE "ContactLog" ADD CONSTRAINT "ContactLog_createdById_fkey"
      FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ContactLog'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING ("tenantId" = current_setting('app.tenant_id', true))
      WITH CHECK ("tenantId" = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END $$;
