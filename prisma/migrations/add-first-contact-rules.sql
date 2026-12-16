-- ─────────────────────────────────────────────────────────────────────────────
-- add-first-contact-rules.sql — NG-54 (BE-13: yasal veri kuralları)
--
-- Purpose: the two records the lawyer's answers of 2026-12-08 need
-- (docs/agent-results/AVUKAT-2026-12-08-leed-gnd.md, Q5 and Q6), plus the one
-- setting the cooldown reads.
--
--   "ContactBlock"  — the platform-wide "do not write to me" list (Q6). No tenant,
--                     no expiry. `subjectHash` = HMAC-SHA256 of the normalised
--                     address under CONTACT_SUBJECT_HASH_KEY; the address is never
--                     stored. RLS ON with the one policy `system_scope`
--                     (SYSTEM_SCOPE_POLICY in scripts/rls-models.ts), like
--                     CookieConsentRecord: fabrika_app reaches it only inside
--                     withSystemScope('subject-scoped'). No FK to LeadContact on
--                     purpose: the 6-month purge of a hidden contact (Q4) must not
--                     take the block with it.
--   "FirstContact"  — one row per first message a tenant sent to a person, keyed
--                     by the same HMAC (Q5). Tenant table: ENABLE + FORCE +
--                     tenant_isolation; system_scope is added to it by the
--                     derived loop in prisma/rls.sql. The cross-tenant read asks
--                     one yes/no question and never returns the other tenant.
--   PlatformSetting "first_contact_cooldown_days" = 14 (Q5). Inserted only when
--                     absent, so an operator's later change survives a re-run.
--                     Changed as the owner (fabrika_app only reads the table).
--
-- The system_scope policy needs system_scope_open() from prisma/rls.sql. On a
-- database where this file runs before rls.sql, ContactBlock's RLS is DISABLEd
-- with a NOTICE (Supabase's ensure_rls would leave it deny-all); `pnpm db:rls`
-- turns it on with the policy, from the same block in prisma/rls.sql.
--
-- Idempotent: IF NOT EXISTS throughout, DROP POLICY IF EXISTS before CREATE,
-- ON CONFLICT DO NOTHING, guarded GRANT. Rollback: add-first-contact-rules.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS "ContactBlock" (
    "subjectHash" TEXT NOT NULL,
    "source"      TEXT NOT NULL,
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ContactBlock_pkey" PRIMARY KEY ("subjectHash")
);

CREATE TABLE IF NOT EXISTS "FirstContact" (
    "id"          TEXT NOT NULL,
    "tenantId"    TEXT NOT NULL,
    "subjectHash" TEXT NOT NULL,
    "sentAt"      TIMESTAMP(3) NOT NULL,
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FirstContact_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "FirstContact_subjectHash_sentAt_idx" ON "FirstContact"("subjectHash", "sentAt");
CREATE INDEX IF NOT EXISTS "FirstContact_tenantId_sentAt_idx" ON "FirstContact"("tenantId", "sentAt");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FirstContact_tenantId_fkey') THEN
    ALTER TABLE "FirstContact" ADD CONSTRAINT "FirstContact_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- FirstContact: tenant table (prisma/rls.sql lists it in the tenant loop too).
ALTER TABLE "FirstContact" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FirstContact" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "FirstContact";
CREATE POLICY tenant_isolation ON "FirstContact"
  USING ("tenantId" = current_setting('app.tenant_id', true))
  WITH CHECK ("tenantId" = current_setting('app.tenant_id', true));

-- ContactBlock: system_scope only.
DO $$
BEGIN
  IF to_regprocedure('public.system_scope_open(regclass)') IS NOT NULL THEN
    ALTER TABLE "ContactBlock" ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS system_scope ON "ContactBlock";
    CREATE POLICY system_scope ON "ContactBlock"
      USING ((SELECT public.system_scope_open('"ContactBlock"'::regclass)))
      WITH CHECK ((SELECT public.system_scope_open('"ContactBlock"'::regclass)));
  ELSE
    ALTER TABLE "ContactBlock" DISABLE ROW LEVEL SECURITY;
    RAISE NOTICE 'add-first-contact-rules: system_scope_open missing (rls.sql not yet applied); RLS off until pnpm db:rls';
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
    -- A block is lifted by deleting it (the person's own choice); it is never edited.
    GRANT SELECT, INSERT, DELETE ON "ContactBlock" TO fabrika_app;
    REVOKE UPDATE, TRUNCATE ON "ContactBlock" FROM fabrika_app;
    -- The ledger is append-only for the app: a deleted row would reopen the cooldown.
    GRANT SELECT, INSERT ON "FirstContact" TO fabrika_app;
    REVOKE UPDATE, DELETE, TRUNCATE ON "FirstContact" FROM fabrika_app;
  END IF;
END $$;

INSERT INTO "PlatformSetting" ("key", "value", "updatedAt")
VALUES ('first_contact_cooldown_days', '14'::jsonb, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
