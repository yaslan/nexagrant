-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- ─────────────────────────────────────────────────────────────────────────────
-- expert-prereg-token-writes.down.sql — rollback for expert-prereg-token-writes.sql (NG-392)
--
-- Order: roll the code back FIRST (verify.ts and register.ts before NG-392 write ExpertPreRegistration
-- directly under 'public-intake' and need the pending exception back), then this file, then roll
-- prisma/rls.sql back in the same deploy (the NG-392 rls.sql drops the exception again on the next
-- `pnpm db:rls`). With the new code still running, dropping the functions makes verification and the
-- re-issue fail closed (an error, no row written).
-- Puts back the NG-243 pair on ExpertPreRegistration (pending exception, the sec-gnd B-2 gap) and
-- drops the four functions (expert_prereg_settle: NG-407) and the three …Prev columns (NG-398 K2-1). No row is deleted. Idempotent: DROP ... IF EXISTS, DROP POLICY IF EXISTS.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF to_regclass('public."ExpertPreRegistration"') IS NOT NULL THEN
    DROP POLICY IF EXISTS intake_no_update ON public."ExpertPreRegistration";
    CREATE POLICY intake_no_update ON public."ExpertPreRegistration" AS RESTRICTIVE FOR UPDATE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent'))
             OR (status = 'pending' AND "emailVerifiedAt" IS NULL))
      WITH CHECK ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent'))
             OR (status = 'pending' AND "emailVerifiedAt" IS NULL)
             OR (status = 'verified' AND "emailVerifiedAt" IS NOT NULL));
    DROP POLICY IF EXISTS intake_no_delete ON public."ExpertPreRegistration";
    CREATE POLICY intake_no_delete ON public."ExpertPreRegistration" AS RESTRICTIVE FOR DELETE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent'))
             OR (status = 'pending' AND "emailVerifiedAt" IS NULL));
  END IF;
END $$;

-- NG-398 signatures (the current ones) and the NG-392 ones, in case this file runs on a database the NG-398 apply never reached.
-- expert_prereg_rollback took (text, text, jsonb) up to NG-398 K1 and takes (text, text, boolean) from
-- NG-398 K2-1 (sec-gnd 2nd re-verify on PR #482); both are dropped.
DROP FUNCTION IF EXISTS public.expert_prereg_settle(text, text);
DROP FUNCTION IF EXISTS public.expert_prereg_reissue(text, text, text, timestamp, text);
DROP FUNCTION IF EXISTS public.expert_prereg_verify(text, integer);
DROP FUNCTION IF EXISTS public.expert_prereg_verify(text, timestamp, integer);
DROP FUNCTION IF EXISTS public.expert_prereg_reissue(text, text, text, timestamp, text, timestamp, integer, timestamp);
DROP FUNCTION IF EXISTS public.expert_prereg_rollback(text, text, boolean);
DROP FUNCTION IF EXISTS public.expert_prereg_rollback(text, text, jsonb);

-- NG-398 K2-1: the link a re-issue replaced. Only the functions above read or write these columns;
-- dropping them loses at most the one former link of a row whose re-issue mail is in flight.
ALTER TABLE "ExpertPreRegistration" DROP COLUMN IF EXISTS "verifyTokenHashPrev";
ALTER TABLE "ExpertPreRegistration" DROP COLUMN IF EXISTS "verifyTokenExpiresAtPrev";
ALTER TABLE "ExpertPreRegistration" DROP COLUMN IF EXISTS "ipHashPrev";
