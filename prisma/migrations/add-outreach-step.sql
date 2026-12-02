-- ─────────────────────────────────────────────────────────────────────────────
-- add-outreach-step.sql — NG-53 / TASK-MW2SU57P7YXA2 (BE-12, spec §6)
--
-- Purpose: "OutreachStep" — the follow-up calendar of a consortium seat invitation. Inviting an
-- organisation to a seat (src/modules/m8/server/seat-transitions.ts inviteSeatCandidate) opens a
-- series of four rows in the same transaction: day 1 (the invitation), day 5 and day 10 (the two
-- reminders, never more) and day 14 (the close). An answer on the seat (CONFIRMED / DECLINED /
-- another organisation) cancels the rows still PENDING. The `m8-outreach-steps` job turns a due
-- row into a draft; nothing is mailed while OUTREACH_AUTO_SEND_ENABLED is off (the default).
--
-- Additive: one new table and two new enum types; no existing table, column or row is touched.
--
-- Integrity: RLS checks a row's own tenantId, a foreign key check does not go through RLS, so the
-- seat is referenced by the composite (seatId, tenantId) → ConsortiumSeat (id, tenantId), the
-- pattern of add-org-readiness-tables.sql. The unique index on the parent already exists there;
-- it is created here too (IF NOT EXISTS) so this file stands alone. Rows go with their seat
-- (ON DELETE CASCADE), the seat with its opportunity, the opportunity with the tenant.
--
-- RLS: strict tenant_isolation, byte-identical to the prisma/rls.sql loop, in this same file so
-- applying it alone leaves no window without a policy (scripts/rls-migrations.ts).
--
-- Idempotency: types guarded by pg_type, table/indexes IF NOT EXISTS, FK guarded by
-- pg_constraint, policy DROP-then-CREATE. A second run, or a run after `prisma db push`, changes
-- nothing. Index and constraint names are Prisma's own.
-- Rollback: prisma/migrations/add-outreach-step.down.sql
-- ─────────────────────────────────────────────────────────────────────────────

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'OutreachStepStatus') THEN
    CREATE TYPE "OutreachStepStatus" AS ENUM ('PENDING', 'DRAFTED', 'SENT', 'CANCELLED', 'DONE');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'OutreachOutcome') THEN
    CREATE TYPE "OutreachOutcome" AS ENUM ('ACCEPTED', 'DECLINED', 'SUPERSEDED', 'MISSED', 'NO_RESPONSE');
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "ConsortiumSeat_id_tenantId_key" ON "ConsortiumSeat"("id", "tenantId");

CREATE TABLE IF NOT EXISTS "OutreachStep" (
  "id"             TEXT NOT NULL,
  "tenantId"       TEXT NOT NULL,
  "seatId"         TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "seriesId"       TEXT NOT NULL,
  "day"            INTEGER NOT NULL,
  "dueAt"          TIMESTAMP(3) NOT NULL,
  "status"         "OutreachStepStatus" NOT NULL DEFAULT 'PENDING',
  "outcome"        "OutreachOutcome",
  "doneAt"         TIMESTAMP(3),
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OutreachStep_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "OutreachStep_seriesId_day_key" ON "OutreachStep"("seriesId", "day");
CREATE INDEX IF NOT EXISTS "OutreachStep_tenantId_status_dueAt_idx" ON "OutreachStep"("tenantId", "status", "dueAt");
CREATE INDEX IF NOT EXISTS "OutreachStep_tenantId_seatId_status_idx" ON "OutreachStep"("tenantId", "seatId", "status");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OutreachStep_seatId_tenantId_fkey') THEN
    ALTER TABLE "OutreachStep" ADD CONSTRAINT "OutreachStep_seatId_tenantId_fkey"
      FOREIGN KEY ("seatId", "tenantId") REFERENCES "ConsortiumSeat"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- ── RLS (byte-identical to prisma/rls.sql) ──
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['OutreachStep'] LOOP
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
    GRANT SELECT, INSERT, UPDATE, DELETE ON "OutreachStep" TO fabrika_app;
  END IF;
END $$;
