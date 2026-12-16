-- ─────────────────────────────────────────────────────────────────────────────
-- add-evidence-org-type.sql — NG-468 / TASK-MXCN8MS7KAQHR (K-590603 = AB, K-590630 = C)
--
-- Purpose: every Evidence row can say which organisation type it belongs to.
--
--   orgType        "OrgType" (the existing enum of Tenant.orgType), NULL = not stated
--   orgTypeSource  CORDIS | USER, NULL while orgType is NULL
--
-- Source (K-590630 = C): when the tenant's PIC (Tenant.pic) matches a CordisOrganization, a new
-- upload takes the type that row's CORDIS participant type maps to (activityType + sme,
-- src/lib/org-type.ts) and is marked CORDIS. Otherwise the value stays NULL and a member picks
-- one; a member may also correct a CORDIS value, which then becomes USER.
--
-- Existing rows: NOT backfilled. Both columns stay NULL and the screen shows "not stated".
-- Deliberate: a type written onto old documents would be a claim nobody made (CLAUDE.md §7).
--
-- Integrity: CHECK "Evidence_orgType_source_pair" — both NULL or both set, so a value never has
-- an unknown origin and a source never names a missing value.
--
-- RLS: no new table. Evidence already carries the strict tenant_isolation policy
-- (prisma/rls.sql); the new columns are covered by it. CordisOrganization, read to derive the
-- value, is system-wide reference data (no tenantId) and is only read.
--
-- Additive and idempotent: the source enum is created only if missing (duplicate_object), the
-- columns with ADD COLUMN IF NOT EXISTS, the CHECK guarded by pg_constraint. A second run, or a
-- run after `prisma db push`, changes nothing. "OrgType" already exists (Tenant.orgType).
-- Rollback: prisma/migrations/add-evidence-org-type.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  CREATE TYPE "EvidenceOrgTypeSource" AS ENUM ('CORDIS', 'USER');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END
$$;

ALTER TABLE "Evidence" ADD COLUMN IF NOT EXISTS "orgType" "OrgType";
ALTER TABLE "Evidence" ADD COLUMN IF NOT EXISTS "orgTypeSource" "EvidenceOrgTypeSource";

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'Evidence_orgType_source_pair'
      AND conrelid = '"Evidence"'::regclass
  ) THEN
    ALTER TABLE "Evidence" ADD CONSTRAINT "Evidence_orgType_source_pair"
      CHECK (("orgType" IS NULL) = ("orgTypeSource" IS NULL));
  END IF;
END
$$;
