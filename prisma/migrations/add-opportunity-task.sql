-- ─────────────────────────────────────────────────────────────────────────────
-- add-opportunity-task.sql — NG-464 / TASK-MXCEPNTKD98LZ
--
-- Purpose: "OpportunityTask" — tasks on a pipeline card (opportunity): a title, the tenant member
-- it is assigned to, a due instant (UTC + the IANA zone it was set in) and a status
-- (TODO / IN_PROGRESS / DONE). Until now the detail page's "tasks" tab showed three fixed template
-- lines and nothing could be assigned to anyone.
--
-- Additive: one new enum type and one new table; no existing table, column or row is changed.
--
-- Integrity: RLS checks a row's own tenantId, a foreign key check does not go through RLS, so the
-- opportunity is referenced by the composite (opportunityId, tenantId) → Opportunity (id, tenantId),
-- the pattern of add-opportunity-note.sql. Tasks go with their opportunity (ON DELETE CASCADE).
-- The assignee and the creator are plain user references, SET NULL when the account is erased:
-- the task is the tenant's record, the link to the person is what goes. That the assignee is a
-- member of this tenant is enforced by the server (src/lib/k5-pipeline/opportunity-tasks.ts),
-- because "User" is not tenant-scoped and a foreign key to it proves nothing about the tenant.
--
-- RLS: strict tenant_isolation, byte-identical to the prisma/rls.sql loop, in this same file so
-- applying it alone leaves no window without a policy (scripts/rls-migrations.ts).
--
-- Idempotency: enum guarded by pg_type, table/indexes IF NOT EXISTS, FKs guarded by pg_constraint,
-- policy DROP-then-CREATE. A second run, or a run after `prisma db push`, changes nothing. Index,
-- constraint and type names are Prisma's own.
-- Rollback: prisma/migrations/add-opportunity-task.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

CREATE UNIQUE INDEX IF NOT EXISTS "Opportunity_id_tenantId_key" ON "Opportunity"("id", "tenantId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'OpportunityTaskStatus') THEN
    CREATE TYPE "OpportunityTaskStatus" AS ENUM ('TODO', 'IN_PROGRESS', 'DONE');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "OpportunityTask" (
  "id"              TEXT NOT NULL,
  "tenantId"        TEXT NOT NULL,
  "opportunityId"   TEXT NOT NULL,
  "title"           TEXT NOT NULL,
  "assigneeUserId"  TEXT,
  "dueAt"           TIMESTAMP(3),
  "dueTz"           TEXT,
  "status"          "OpportunityTaskStatus" NOT NULL DEFAULT 'TODO',
  "doneAt"          TIMESTAMP(3),
  "createdByUserId" TEXT,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OpportunityTask_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "OpportunityTask_tenantId_opportunityId_createdAt_idx" ON "OpportunityTask"("tenantId", "opportunityId", "createdAt");
CREATE INDEX IF NOT EXISTS "OpportunityTask_tenantId_assigneeUserId_status_idx" ON "OpportunityTask"("tenantId", "assigneeUserId", "status");
CREATE INDEX IF NOT EXISTS "OpportunityTask_assigneeUserId_idx" ON "OpportunityTask"("assigneeUserId");
CREATE INDEX IF NOT EXISTS "OpportunityTask_createdByUserId_idx" ON "OpportunityTask"("createdByUserId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OpportunityTask_opportunityId_tenantId_fkey') THEN
    ALTER TABLE "OpportunityTask" ADD CONSTRAINT "OpportunityTask_opportunityId_tenantId_fkey"
      FOREIGN KEY ("opportunityId", "tenantId") REFERENCES "Opportunity"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OpportunityTask_assigneeUserId_fkey') THEN
    ALTER TABLE "OpportunityTask" ADD CONSTRAINT "OpportunityTask_assigneeUserId_fkey"
      FOREIGN KEY ("assigneeUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OpportunityTask_createdByUserId_fkey') THEN
    ALTER TABLE "OpportunityTask" ADD CONSTRAINT "OpportunityTask_createdByUserId_fkey"
      FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- ── RLS (byte-identical to prisma/rls.sql) ──
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['OpportunityTask'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING ("tenantId" = current_setting('app.tenant_id', true))
      WITH CHECK ("tenantId" = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END $$;

-- Default privileges reach only roles that existed when rls-app-role.sql last
-- ran (same reasoning as add-notification.sql). Same set rls-app-role.sql grants on every table.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "OpportunityTask" TO fabrika_app;
  END IF;
END $$;
