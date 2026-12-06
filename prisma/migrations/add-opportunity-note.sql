-- ─────────────────────────────────────────────────────────────────────────────
-- add-opportunity-note.sql — NG-455 / TASK-MXC1TFRAPIZ3S
--
-- Purpose: "OpportunityNote" — the notes posted on a pipeline card. Until now a note posted on
-- the board went only to a process-local buffer (src/lib/k5-pipeline/pipelineStore.ts) that never
-- held database-loaded cards, the action reported success anyway, and the board page never read
-- notes back: every note was gone on the next page load. The first note typed into the "new
-- opportunity" form went to "Opportunity"."notes", a column the board does not read.
--
-- Additive: one new table and one backfill into it; no existing table, column or row is changed.
-- "Opportunity"."notes" is kept as written.
--
-- Integrity: RLS checks a row's own tenantId, a foreign key check does not go through RLS, so the
-- opportunity is referenced by the composite (opportunityId, tenantId) → Opportunity (id, tenantId),
-- the pattern of add-project-idea-decision-log.sql. Notes go with their opportunity (ON DELETE
-- CASCADE). The author is a plain user reference, SET NULL when the account is erased: the note is
-- the tenant's record, the link to the person is what goes (docs/DATA_MODEL.md §5 erasure table).
--
-- Backfill: every live opportunity with a non-blank "notes" value and no note row yet gets that
-- text as its first note, dated with the opportunity's createdAt, with no author (none was ever
-- recorded; inventing one would attribute the text to someone who may not have written it). The
-- id is derived from the opportunity id ('oppnote-initial-' || id), so the row is the same on every
-- run and ON CONFLICT DO NOTHING plus NOT EXISTS make a re-run insert nothing. It runs per tenant
-- with app.tenant_id set to that tenant, so it passes the strict tenant_isolation policy of both
-- tables under FORCE RLS whatever role applies it (Tenant carries no RLS, so it can be listed).
--
-- RLS: strict tenant_isolation, byte-identical to the prisma/rls.sql loop, in this same file so
-- applying it alone leaves no window without a policy (scripts/rls-migrations.ts).
--
-- Idempotency: table/indexes IF NOT EXISTS, FKs guarded by pg_constraint, policy DROP-then-CREATE,
-- backfill keyed as above. A second run, or a run after `prisma db push`, changes nothing. Index
-- and constraint names are Prisma's own.
-- Rollback: prisma/migrations/add-opportunity-note.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

CREATE UNIQUE INDEX IF NOT EXISTS "Opportunity_id_tenantId_key" ON "Opportunity"("id", "tenantId");

CREATE TABLE IF NOT EXISTS "OpportunityNote" (
  "id"            TEXT NOT NULL,
  "tenantId"      TEXT NOT NULL,
  "opportunityId" TEXT NOT NULL,
  "authorUserId"  TEXT,
  "text"          TEXT NOT NULL,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OpportunityNote_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "OpportunityNote_tenantId_opportunityId_createdAt_idx" ON "OpportunityNote"("tenantId", "opportunityId", "createdAt");
CREATE INDEX IF NOT EXISTS "OpportunityNote_authorUserId_idx" ON "OpportunityNote"("authorUserId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OpportunityNote_opportunityId_tenantId_fkey') THEN
    ALTER TABLE "OpportunityNote" ADD CONSTRAINT "OpportunityNote_opportunityId_tenantId_fkey"
      FOREIGN KEY ("opportunityId", "tenantId") REFERENCES "Opportunity"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OpportunityNote_authorUserId_fkey') THEN
    ALTER TABLE "OpportunityNote" ADD CONSTRAINT "OpportunityNote_authorUserId_fkey"
      FOREIGN KEY ("authorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- ── RLS (byte-identical to prisma/rls.sql) ──
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['OpportunityNote'] LOOP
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
    GRANT SELECT, INSERT, UPDATE, DELETE ON "OpportunityNote" TO fabrika_app;
  END IF;
END $$;

-- ── Backfill: "Opportunity"."notes" → first OpportunityNote, per tenant ──
DO $$
DECLARE
  t text;
  previous text := current_setting('app.tenant_id', true);
BEGIN
  FOR t IN SELECT "id" FROM "Tenant" LOOP
    PERFORM set_config('app.tenant_id', t, true);
    INSERT INTO "OpportunityNote" ("id", "tenantId", "opportunityId", "authorUserId", "text", "createdAt")
    SELECT 'oppnote-initial-' || o."id", o."tenantId", o."id", NULL, o."notes", o."createdAt"
      FROM "Opportunity" o
     WHERE o."tenantId" = t
       AND o."deletedAt" IS NULL
       AND o."notes" IS NOT NULL
       AND btrim(o."notes") <> ''
       AND NOT EXISTS (SELECT 1 FROM "OpportunityNote" n WHERE n."opportunityId" = o."id" AND n."tenantId" = o."tenantId")
    ON CONFLICT ("id") DO NOTHING;
  END LOOP;
  PERFORM set_config('app.tenant_id', coalesce(previous, ''), true);
END $$;
