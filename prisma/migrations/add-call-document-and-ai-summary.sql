-- ─────────────────────────────────────────────────────────────────────────────
-- add-call-document-and-ai-summary.sql — NG-47 (BE-06)
--
-- Purpose: two additive tables behind the call detail screen (NG-13):
--
--   "CallDocument"  — the public documents of a call topic (call text, work
--     programme, FAQ, templates): name, kind, source URL, retrieval time, and the
--     archived copy when one was made. Shared reference data like "Topic": no
--     tenantId, no policy (SYSTEM_WIDE in scripts/rls-models.ts), RLS DISABLEd
--     right after CREATE (Supabase ensure_rls; CHECK 4c). Written only by the
--     platform (K1 ingest, platform admin); the API refuses tenant writes.
--
--   "CallAiSummary" — one tenant's AI summary of one topic, per locale. Always a
--     draft: the CHECK below fixes label = 'DRAFT', so no row can present itself
--     as a verdict (ADR-005, CLAUDE.md "Yapma"). Keeps source, source version
--     (hash of the exact data sent to the model), provider, model and time.
--     Tenant-scoped: ENABLE + FORCE + tenant_isolation, byte-identical to
--     prisma/rls.sql (CHECK 4b).
--
-- Idempotent: CREATE … IF NOT EXISTS, guarded constraints, DROP POLICY IF EXISTS
-- before CREATE POLICY, guarded GRANTs. Running it twice is a no-op.
-- No existing table or row is changed.
-- Rollback: add-call-document-and-ai-summary.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS "CallDocument" (
  "id"          TEXT NOT NULL,
  "topicId"     TEXT NOT NULL,
  "name"        TEXT NOT NULL,
  "kind"        TEXT NOT NULL,
  "sourceUrl"   TEXT NOT NULL,
  "storageUrl"  TEXT,
  "contentHash" TEXT,
  "retrievedAt" TIMESTAMP(3) NOT NULL,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"   TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CallDocument_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "CallDocument" DISABLE ROW LEVEL SECURITY;  -- policy-less by design (rls-models.ts SYSTEM_WIDE)

CREATE UNIQUE INDEX IF NOT EXISTS "CallDocument_topicId_sourceUrl_key"
  ON "CallDocument" ("topicId", "sourceUrl");
CREATE INDEX IF NOT EXISTS "CallDocument_topicId_retrievedAt_idx"
  ON "CallDocument" ("topicId", "retrievedAt");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CallDocument_topicId_fkey') THEN
    ALTER TABLE "CallDocument"
      ADD CONSTRAINT "CallDocument_topicId_fkey"
      FOREIGN KEY ("topicId") REFERENCES "Topic"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CallDocument_kind_check') THEN
    ALTER TABLE "CallDocument" ADD CONSTRAINT "CallDocument_kind_check"
      CHECK ("kind" IN ('CALL_TEXT','WORK_PROGRAMME','FAQ','TEMPLATE','ANNEX','GUIDE','OTHER'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CallDocument_sourceUrl_https_check') THEN
    ALTER TABLE "CallDocument" ADD CONSTRAINT "CallDocument_sourceUrl_https_check"
      CHECK ("sourceUrl" LIKE 'https://%');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "CallAiSummary" (
  "id"            TEXT NOT NULL,
  "tenantId"      TEXT NOT NULL,
  "topicId"       TEXT NOT NULL,
  "locale"        TEXT NOT NULL,
  "label"         TEXT NOT NULL DEFAULT 'DRAFT',
  "text"          TEXT NOT NULL,
  "source"        TEXT NOT NULL,
  "sourceVersion" TEXT NOT NULL,
  "provider"      TEXT NOT NULL,
  "model"         TEXT NOT NULL,
  "generatedAt"   TIMESTAMP(3) NOT NULL,
  "generatedBy"   TEXT,
  CONSTRAINT "CallAiSummary_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "CallAiSummary_tenantId_topicId_locale_key"
  ON "CallAiSummary" ("tenantId", "topicId", "locale");
CREATE INDEX IF NOT EXISTS "CallAiSummary_tenantId_generatedAt_idx"
  ON "CallAiSummary" ("tenantId", "generatedAt");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CallAiSummary_tenantId_fkey') THEN
    ALTER TABLE "CallAiSummary"
      ADD CONSTRAINT "CallAiSummary_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
      ON DELETE CASCADE ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CallAiSummary_topicId_fkey') THEN
    ALTER TABLE "CallAiSummary"
      ADD CONSTRAINT "CallAiSummary_topicId_fkey"
      FOREIGN KEY ("topicId") REFERENCES "Topic"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  -- ADR-005: an AI summary is a draft, always. Not a column default alone: a CHECK, so no
  -- writer (app, script, admin console) can store a row that reads as a verdict.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CallAiSummary_label_draft_check') THEN
    ALTER TABLE "CallAiSummary" ADD CONSTRAINT "CallAiSummary_label_draft_check"
      CHECK ("label" = 'DRAFT');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CallAiSummary_locale_check') THEN
    ALTER TABLE "CallAiSummary" ADD CONSTRAINT "CallAiSummary_locale_check"
      CHECK ("locale" IN ('tr','en'));
  END IF;
END $$;

ALTER TABLE "CallAiSummary" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CallAiSummary" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "CallAiSummary";
CREATE POLICY tenant_isolation ON "CallAiSummary"
  USING ("tenantId" = current_setting('app.tenant_id', true))
  WITH CHECK ("tenantId" = current_setting('app.tenant_id', true));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    -- Shared reference data: the app reads it; the platform admin route writes it.
    GRANT SELECT, INSERT, UPDATE ON "CallDocument" TO fabrika_app;
    REVOKE DELETE, TRUNCATE ON "CallDocument" FROM fabrika_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "CallAiSummary" TO fabrika_app;
  END IF;
END $$;
