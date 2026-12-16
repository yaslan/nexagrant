-- ─────────────────────────────────────────────────────────────────────────────
-- add-consortium-seat-nda-withdrawal.sql — NG-390 (NG-33 follow-up; K-589950 = A, K-589952 = A)
--
-- Purpose: G1 (spec §12) asks that every seated critical member has signed the NDA, and a member
-- that leaves the consortium is recorded and its seat reopened. Per the owner decisions the seat
-- row carries both, no new table:
--
--   ndaSignedAt              when the seated member's NDA was signed; NULL = no NDA on file
--   ndaSignedById            the user who recorded it (User, ON DELETE SET NULL)
--   withdrawnAt              when the last member withdrew from this seat
--   withdrawalReason         why (free text, length checked by the action)
--   withdrawnById            the user who recorded the withdrawal (User, ON DELETE SET NULL)
--   withdrawnOrganizationId  / withdrawnPartnerOrgId: who withdrew (the seat's member columns are
--                            cleared when the seat reopens)
--
-- SeatStatus gains WITHDRAWN. The withdrawal action reopens the seat (OPEN); a WITHDRAWN seat is
-- never filled for G1 and may be invited again. The new value is not used in this file (Postgres
-- refuses a new enum value in the transaction that adds it).
--
-- Existing rows: all new columns NULL, i.e. no NDA on file and no withdrawal. G1 refuses a seated
-- critical member without an NDA (G1_NO_NDA) only for a tenant whose `requireNdaForCriticalSeats`
-- setting is on; tenants created before NG-390 have no such setting, so these NULLs stop nothing.
--
-- RLS: no new table. ConsortiumSeat already carries tenant_isolation (prisma/rls.sql); the new
-- columns are covered by it.
--
-- Additive and idempotent: ADD VALUE IF NOT EXISTS, ADD COLUMN IF NOT EXISTS (nullable, no default,
-- no table rewrite), indexes IF NOT EXISTS, FKs guarded by pg_constraint. A second run changes
-- nothing. Rollback: add-consortium-seat-nda-withdrawal.down.sql.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TYPE "SeatStatus" ADD VALUE IF NOT EXISTS 'WITHDRAWN';

ALTER TABLE "ConsortiumSeat" ADD COLUMN IF NOT EXISTS "ndaSignedAt" TIMESTAMP(3);
ALTER TABLE "ConsortiumSeat" ADD COLUMN IF NOT EXISTS "ndaSignedById" TEXT;
ALTER TABLE "ConsortiumSeat" ADD COLUMN IF NOT EXISTS "withdrawnAt" TIMESTAMP(3);
ALTER TABLE "ConsortiumSeat" ADD COLUMN IF NOT EXISTS "withdrawalReason" TEXT;
ALTER TABLE "ConsortiumSeat" ADD COLUMN IF NOT EXISTS "withdrawnById" TEXT;
ALTER TABLE "ConsortiumSeat" ADD COLUMN IF NOT EXISTS "withdrawnOrganizationId" TEXT;
ALTER TABLE "ConsortiumSeat" ADD COLUMN IF NOT EXISTS "withdrawnPartnerOrgId" TEXT;

CREATE INDEX IF NOT EXISTS "ConsortiumSeat_ndaSignedById_idx" ON "ConsortiumSeat"("ndaSignedById");
CREATE INDEX IF NOT EXISTS "ConsortiumSeat_withdrawnById_idx" ON "ConsortiumSeat"("withdrawnById");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ConsortiumSeat_ndaSignedById_fkey') THEN
    ALTER TABLE "ConsortiumSeat" ADD CONSTRAINT "ConsortiumSeat_ndaSignedById_fkey"
      FOREIGN KEY ("ndaSignedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ConsortiumSeat_withdrawnById_fkey') THEN
    ALTER TABLE "ConsortiumSeat" ADD CONSTRAINT "ConsortiumSeat_withdrawnById_fkey"
      FOREIGN KEY ("withdrawnById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
