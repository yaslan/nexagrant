-- ─────────────────────────────────────────────────────────────────────────────
-- expert-prereg-token-writes.sql — NG-392 (sec-gnd B-2 on PR #465, NG-243 follow-up)
--
-- Purpose: NG-243 made the anonymous intake tables append-only for the intake purposes, with one
-- exception on ExpertPreRegistration: a PENDING row (status 'pending', "emailVerifiedAt" NULL) stayed
-- open to UPDATE and DELETE under 'public-intake', because register.ts (link re-issue, rollback of a
-- failed mail) and verify.ts wrote it there. That exception is bound to the row's state, not to its
-- owner: an intake caller that knew the id of someone else's pending row could verify it, rewrite it
-- or delete it (live probe: UPDATE 1, DELETE 1). This file moves the authority from the row condition
-- to the function input and drops the exception:
--
--   * expert_prereg_verify(p_token, p_founder_number): verifies the ONE pending, unexpired row
--     whose "verifyTokenHash" is sha256(p_token). "Unexpired" and the verification time are the
--     database clock (NG-398 K3-1: no caller clock, so an old p_now cannot revive an expired link).
--     The raw token exists only in the expert's mail; the
--     function hashes it itself, so the stored hash (readable to 'public-intake' through SELECT, the
--     form reads it) is not a key. p_founder_number must be NULL or the number ExpertFounderCounter
--     holds right now (verify.ts raises the counter first, under EXPERT_PREREG_LOCK_KEY); any other
--     number is refused with an error, so the caller cannot pick a founder number.
--   * expert_prereg_reissue(p_id, p_email, p_token, p_expires, p_ip_hash): the re-issue of a pending
--     registration (register.ts, FO-26/F6). Touches the pending row with that id AND that e-mail only,
--     and only its link columns ("verifyTokenHash" = sha256(p_token), "verifyTokenExpiresAt",
--     "ipHash", "lastSubmittedAt", "verifyMailCount", "verifyMailWindowStart"); the profile, the
--     consents, status and createdAt stay. NG-398 K2-2: the database owns the counters. Under the row
--     lock: a re-issue within 5 minutes of lastSubmittedAt returns 0 (cooldown); the day window is open
--     while now() - verifyMailWindowStart < 24 h, then verifyMailCount = count + 1, else the window
--     restarts at now() with count 1; a count already at 3 (EXPERT_PREREG_DAILY_MAIL_LIMIT, constants.ts)
--     returns 0. The caller sends no counter, window or clock, so it cannot reset them. p_expires must
--     lie in (now(), now() + 24 h + 1 min] (VERIFY_TOKEN_TTL_MS; the minute is clock slack, K2-b). The e-mail is the
--     form's own key: anyone may re-submit an address. The token is the CALLER's choice: the database
--     does not send the mail, so it cannot tell the link it stores from one the caller keeps.
--     NG-398 K2-1 (sec-gnd 2nd re-verify on PR #482): before it overwrites them, the re-issue copies the
--     row's current "verifyTokenHash", "verifyTokenExpiresAt" and "ipHash" into "verifyTokenHashPrev",
--     "verifyTokenExpiresAtPrev" and "ipHashPrev" (same row). Those three columns are the ONLY source a
--     rollback restores from.
--   * expert_prereg_rollback(p_id, p_token, p_restore): undoes the write of a request whose mail could
--     not be sent. Only the pending row with that id whose link is sha256(p_token), i.e. the link the
--     caller wrote last (see "Remaining risk": a re-issue makes that link the caller's).
--     p_restore false: the row is new and is deleted.
--     p_restore true: the re-issue's link is undone from the row's own …Prev columns; the caller passes
--     no hash, expiry or IP hash (NG-398 K2-1: the jsonb p_previous it used to read is gone, so a caller
--     cannot write a link of its own choosing). Only while the current link is unexpired (an expired link
--     is not revived) and only when "verifyTokenHashPrev" is set (otherwise 0, nothing written). The
--     expiry written back is LEAST(current expiry, "verifyTokenExpiresAtPrev"): a rollback cannot
--     lengthen a link's life. The …Prev columns are cleared in the same UPDATE, so a restore is
--     single-use (a second rollback finds neither the token nor a Prev and returns 0).
--     NG-398 K1 (sec-gnd on PR #482): lastSubmittedAt, verifyMailCount and verifyMailWindowStart are
--     NOT written back: a failed mail uses up its cooldown and its place in the day quota, so a rollback
--     cannot reset either.
--     NG-407 (sec-gnd NG-398 K3-b): a restore is the undo of a mail that failed, so it is reachable only
--     within 10 minutes of the re-issue ("lastSubmittedAt", which the re-issue sets to now() and the
--     rollback does not write back; REISSUE_RESTORE_WINDOW_MS in constants.ts). The mailer gives up
--     within a minute (mailer.ts timeouts), so the window is never the reason a real rollback fails.
--   * expert_prereg_settle(p_id, p_token): NG-407 (K3-b). The re-issue's mail went out, so the former link
--     is no longer needed: clears the three …Prev columns of the pending row with that id whose link is
--     sha256(p_token). Writes nothing else. Returns 0 when nothing is stored. A process that dies between
--     the re-issue and this call leaves the …Prev columns behind; the window above makes them unusable,
--     and the nightly purge (retention.ts) clears them.
--   expert_prereg_verify clears the …Prev columns of the row it verifies (no stored former link outlives
--   the pending state).
--   Each returns the number of rows it touched (0 or 1); a malformed token touches nothing.
--   SECURITY DEFINER, search_path fixed to public, pg_temp. ExpertPreRegistration is ENABLE (not FORCE)
--   RLS, so the owner writes it directly and the RESTRICTIVE policies below do not bind it. No scope
--   is entered or set. Scope check (sec-gnd K2-1 on PR #468): each function touches nothing (returns 0)
--   unless the transaction holds an open, sealed 'public-intake' scope (enter_system_scope; the seal is
--   checked by public.system_scope_sealed(), prisma/rls.sql), the one purpose its callers run under.
--   Outside that scope, under another purpose, or with app.system_scope_purpose forged by SET LOCAL
--   after another purpose was entered, a write is not reachable. EXECUTE: PUBLIC, anon, authenticated
--   revoked; fabrika_app granted by name (NG-213).
--
-- Remaining risk (sec-gnd K1-1 on PR #468, accepted by the owner 2026-11-28): the token is produced by
-- the application, and the database does not send the mail. Someone who can run SQL inside
-- 'public-intake' (as fabrika_app) can read a pending row's id and e-mail (the form's SELECT), call
-- expert_prereg_reissue with a token of their own choosing, then expert_prereg_verify or
-- expert_prereg_rollback(p_restore false) with that token, and so verify or delete that pending row.
-- That is NG-243 B-2's effect on pending rows, two calls instead of one; it is NOT closed here and
-- cannot be closed in the database layer while the application sends the mail. What NG-392 closes:
-- arbitrary column writes in one statement, any change to the profile or the consents, and any reach
-- into a verified or disabled row. tests/public-intake-append-only.live.test.ts (P3, P4) measures the
-- residual as a known value; if it is ever narrowed that test turns red and this text changes with it.
--   * The DO block at the end is prisma/rls.sql's NG-243 block, byte for byte (tests/rls-coverage.test.ts
--     compares them): ExpertPreRegistration's intake_no_update / intake_no_delete lose the pending
--     exception, so under the intake purposes no UPDATE or DELETE reaches any of its rows. The other
--     three tables are re-created unchanged. intake-append-only.sql (earlier in apply-order.txt) still
--     creates the NG-243 version; this file and rls.sql replace it.
--
-- Deploy: together with the code (verify.ts, register.ts call the functions). The functions alone are
-- additive; the policy change is what needs the new code: the old code's UPDATE/DELETE under
-- 'public-intake' would touch 0 rows and Prisma's update/delete would throw (verify answers 500,
-- re-issue answers 'server'), fail closed, no row written half.
-- Idempotent: ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE FUNCTION, REVOKE/GRANT, DROP POLICY IF EXISTS
-- before each CREATE. Touches no rows when applied (the three …Prev columns are added NULL, no default).
-- Rollback: prisma/migrations/expert-prereg-token-writes.down.sql (code first, then the down file).
-- ─────────────────────────────────────────────────────────────────────────────

-- NG-398: the signatures that took a caller clock or caller counters are dropped first, so no old
-- overload (granted to fabrika_app in the earlier apply) stays callable beside the new ones.
DROP FUNCTION IF EXISTS public.expert_prereg_verify(text, timestamp, integer);
DROP FUNCTION IF EXISTS public.expert_prereg_reissue(text, text, text, timestamp, text, timestamp, integer, timestamp);
-- NG-398 K2-1: the rollback that read a link from the caller's jsonb is dropped; the new one takes a boolean.
DROP FUNCTION IF EXISTS public.expert_prereg_rollback(text, text, jsonb);

-- NG-398 K2-1: the link a re-issue overwrote, kept on the same row so a failed mail can restore it
-- without trusting the caller. Same table, so the same RLS policies cover them (prisma/rls.sql).
ALTER TABLE "ExpertPreRegistration" ADD COLUMN IF NOT EXISTS "verifyTokenHashPrev" TEXT;
ALTER TABLE "ExpertPreRegistration" ADD COLUMN IF NOT EXISTS "verifyTokenExpiresAtPrev" TIMESTAMP(3);
ALTER TABLE "ExpertPreRegistration" ADD COLUMN IF NOT EXISTS "ipHashPrev" TEXT;

CREATE OR REPLACE FUNCTION public.expert_prereg_verify(p_token text, p_founder_number integer)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  n integer;
  -- The table holds naive UTC (timestamp(3)); now() is timestamptz, so convert before comparing.
  v_now timestamp(3) := (now() AT TIME ZONE 'utc')::timestamp(3);
BEGIN
  -- sec-gnd K2-1 (PR #468): only inside an open, sealed 'public-intake' scope (see the file header).
  IF NOT (coalesce(current_setting('app.system_scope', true), '') = 'on'
          AND coalesce(current_setting('app.system_scope_purpose', true), '') = 'public-intake'
          AND public.system_scope_sealed()) THEN
    RETURN 0;
  END IF;
  IF p_token IS NULL OR p_token !~ '^[0-9a-f]{64}$' THEN
    RETURN 0;
  END IF;
  IF p_founder_number IS NOT NULL
     AND p_founder_number IS DISTINCT FROM (SELECT c."lastNumber" FROM "ExpertFounderCounter" c WHERE c."id" = 1) THEN
    RAISE EXCEPTION 'expert_prereg_verify: founder number % is not the one ExpertFounderCounter holds', p_founder_number
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE "ExpertPreRegistration"
     SET "status" = 'verified', "emailVerifiedAt" = v_now, "founderNumber" = p_founder_number,
         "verifyTokenHashPrev" = NULL, "verifyTokenExpiresAtPrev" = NULL, "ipHashPrev" = NULL
   WHERE "verifyTokenHash" = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
     AND "status" = 'pending'
     AND "emailVerifiedAt" IS NULL
     AND "verifyTokenExpiresAt" > v_now;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$fn$;

COMMENT ON FUNCTION public.expert_prereg_verify(text, integer) IS
  'NG-392/NG-398: verifies the one pending, unexpired ExpertPreRegistration row whose verifyTokenHash is sha256(p_token) (raw token, hashed here); expiry and time are now() (UTC). p_founder_number NULL or the ExpertFounderCounter value. Returns rows touched (0|1).';

CREATE OR REPLACE FUNCTION public.expert_prereg_reissue(
  p_id text, p_email text, p_token text, p_expires timestamp(3), p_ip_hash text)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  n integer;
  v_now timestamp(3) := (now() AT TIME ZONE 'utc')::timestamp(3);
  last_sent timestamp(3);
  mail_count integer;
  window_start timestamp(3);
  window_open boolean;
  mails_today integer;
BEGIN
  -- sec-gnd K2-1 (PR #468): only inside an open, sealed 'public-intake' scope (see the file header).
  IF NOT (coalesce(current_setting('app.system_scope', true), '') = 'on'
          AND coalesce(current_setting('app.system_scope_purpose', true), '') = 'public-intake'
          AND public.system_scope_sealed()) THEN
    RETURN 0;
  END IF;
  IF p_id IS NULL OR p_email IS NULL OR p_token IS NULL OR p_token !~ '^[0-9a-f]{64}$' OR p_expires IS NULL THEN
    RETURN 0;
  END IF;
  -- The link lives at most one day (constants.ts VERIFY_TOKEN_TTL_MS); the IP hash is HMAC-SHA256 hex or NULL.
  -- NG-398 K2-b: the application sets p_expires from its own clock; one minute of slack keeps an app
  -- clock slightly ahead of the database (or a rounding of now() to ms) from turning every re-issue into 0.
  IF p_expires <= v_now OR p_expires > v_now + interval '24 hours 1 minute' THEN
    RETURN 0;
  END IF;
  IF p_ip_hash IS NOT NULL AND p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN 0;
  END IF;

  -- NG-398 K2-2: the counters and the cooldown are read and written here, under the row lock, so the
  -- caller cannot send a count or a window of its own. Same rules as register.ts (constants.ts).
  SELECT r."lastSubmittedAt", r."verifyMailCount", r."verifyMailWindowStart"
    INTO last_sent, mail_count, window_start
    FROM "ExpertPreRegistration" r
   WHERE r."id" = p_id AND r."email" = p_email AND r."status" = 'pending' AND r."emailVerifiedAt" IS NULL
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;
  -- RESEND_COOLDOWN_MS = 5 min
  IF last_sent IS NOT NULL AND last_sent > v_now - interval '5 minutes' THEN
    RETURN 0;
  END IF;
  -- MAIL_DAY_MS = 24 h; EXPERT_PREREG_DAILY_MAIL_LIMIT = 3 (the first registration counts as one)
  window_open := window_start IS NOT NULL AND v_now - window_start < interval '24 hours';
  mails_today := CASE WHEN window_open THEN coalesce(mail_count, 0) ELSE 0 END;
  IF mails_today >= 3 THEN
    RETURN 0;
  END IF;

  -- NG-398 K2-1: the right-hand side reads the row as it was before this UPDATE, so the …Prev columns
  -- receive the link being replaced. A rollback restores from them only.
  UPDATE "ExpertPreRegistration"
     SET "verifyTokenHashPrev" = "verifyTokenHash",
         "verifyTokenExpiresAtPrev" = "verifyTokenExpiresAt",
         "ipHashPrev" = "ipHash",
         "verifyTokenHash" = encode(sha256(convert_to(p_token, 'UTF8')), 'hex'),
         "verifyTokenExpiresAt" = p_expires,
         "ipHash" = p_ip_hash,
         "lastSubmittedAt" = v_now,
         "verifyMailCount" = mails_today + 1,
         "verifyMailWindowStart" = CASE WHEN window_open THEN window_start ELSE v_now END
   WHERE "id" = p_id
     AND "email" = p_email
     AND "status" = 'pending'
     AND "emailVerifiedAt" IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$fn$;

COMMENT ON FUNCTION public.expert_prereg_reissue(text, text, text, timestamp, text) IS
  'NG-392/NG-398: re-issues the link of the pending ExpertPreRegistration row with this id AND e-mail: only the six link columns move (hash = sha256(p_token)), and the replaced hash, expiry and IP hash go to the three …Prev columns (NG-398 K2-1). Cooldown, day window and counter are computed here from now(); a refused re-issue returns 0. Returns rows touched (0|1).';

CREATE OR REPLACE FUNCTION public.expert_prereg_rollback(p_id text, p_token text, p_restore boolean)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  n integer;
  h text;
  v_now timestamp(3) := (now() AT TIME ZONE 'utc')::timestamp(3);
BEGIN
  -- sec-gnd K2-1 (PR #468): only inside an open, sealed 'public-intake' scope (see the file header).
  IF NOT (coalesce(current_setting('app.system_scope', true), '') = 'on'
          AND coalesce(current_setting('app.system_scope_purpose', true), '') = 'public-intake'
          AND public.system_scope_sealed()) THEN
    RETURN 0;
  END IF;
  IF p_id IS NULL OR p_token IS NULL OR p_token !~ '^[0-9a-f]{64}$' OR p_restore IS NULL THEN
    RETURN 0;
  END IF;
  h := encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
  IF NOT p_restore THEN
    DELETE FROM "ExpertPreRegistration"
     WHERE "id" = p_id AND "verifyTokenHash" = h AND "status" = 'pending' AND "emailVerifiedAt" IS NULL;
  ELSE
    -- NG-398 K2-1 (sec-gnd 2nd re-verify on PR #482): the link comes back from the row's own …Prev
    -- columns, which expert_prereg_reissue filled with the link it replaced. The caller passes no
    -- link values, so it cannot write a hash of its own choosing (C11).
    --   * the current link must still be live: an expired row is not revived (C9);
    --   * the expiry written back is never later than the current one or the stored one (C10: no
    --     lengthening). A NULL stored expiry stays NULL (a dead link), LEAST would skip it;
    --   * no stored link (verifyTokenHashPrev NULL): nothing is written, 0;
    --   * the …Prev columns are cleared in the same UPDATE: one restore per re-issue.
    -- NG-398 K1 (sec-gnd on PR #482): lastSubmittedAt, verifyMailCount and verifyMailWindowStart stay
    -- as expert_prereg_reissue wrote them, so a failed mail keeps its place in the cooldown and the
    -- day quota.
    --   * NG-407 (K3-b): only within 10 minutes of the re-issue (lastSubmittedAt). Later, the re-issue's
    --     mail either went out (expert_prereg_settle cleared the …Prev columns) or its process died; a
    --     holder of the current raw token cannot bring the former link back after that.
    UPDATE "ExpertPreRegistration"
       SET "verifyTokenHash" = "verifyTokenHashPrev",
           "verifyTokenExpiresAt" = CASE WHEN "verifyTokenExpiresAtPrev" IS NULL THEN NULL
                                         ELSE LEAST("verifyTokenExpiresAt", "verifyTokenExpiresAtPrev") END,
           "ipHash" = "ipHashPrev",
           "verifyTokenHashPrev" = NULL,
           "verifyTokenExpiresAtPrev" = NULL,
           "ipHashPrev" = NULL
     WHERE "id" = p_id AND "verifyTokenHash" = h AND "status" = 'pending' AND "emailVerifiedAt" IS NULL
       AND "verifyTokenExpiresAt" > v_now
       AND "verifyTokenHashPrev" IS NOT NULL
       AND "lastSubmittedAt" > v_now - interval '10 minutes';
  END IF;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$fn$;

COMMENT ON FUNCTION public.expert_prereg_rollback(text, text, boolean) IS
  'NG-392/NG-398: undoes a registration write whose mail failed, on the pending ExpertPreRegistration row with this id whose verifyTokenHash is sha256(p_token) only: p_restore false deletes it; p_restore true restores verifyTokenHash, verifyTokenExpiresAt and ipHash from the row''s own …Prev columns (written by expert_prereg_reissue) and clears them, only while the current link is unexpired, never lengthening it, 0 when no Prev is stored (NG-398 K2-1), only within 10 minutes of the re-issue (NG-407). The cooldown and the mail counters stay (K1). Returns rows touched (0|1).';

CREATE OR REPLACE FUNCTION public.expert_prereg_settle(p_id text, p_token text)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  n integer;
  h text;
BEGIN
  -- Same guard as the other three: only inside an open, sealed 'public-intake' scope.
  IF NOT (coalesce(current_setting('app.system_scope', true), '') = 'on'
          AND coalesce(current_setting('app.system_scope_purpose', true), '') = 'public-intake'
          AND public.system_scope_sealed()) THEN
    RETURN 0;
  END IF;
  IF p_id IS NULL OR p_token IS NULL OR p_token !~ '^[0-9a-f]{64}$' THEN
    RETURN 0;
  END IF;
  h := encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
  -- NG-407 (sec-gnd NG-398 K3-b): the re-issue's mail went out; the former link is not kept.
  UPDATE "ExpertPreRegistration"
     SET "verifyTokenHashPrev" = NULL,
         "verifyTokenExpiresAtPrev" = NULL,
         "ipHashPrev" = NULL
   WHERE "id" = p_id AND "verifyTokenHash" = h AND "status" = 'pending' AND "emailVerifiedAt" IS NULL
     AND "verifyTokenHashPrev" IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$fn$;

COMMENT ON FUNCTION public.expert_prereg_settle(text, text) IS
  'NG-407: after the re-issue''s mail went out, clears the three …Prev columns of the pending ExpertPreRegistration row with this id whose verifyTokenHash is sha256(p_token), so no later rollback can bring the former link back. Writes nothing else. Returns rows touched (0|1).';

DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.expert_prereg_verify(text, integer)',
    'public.expert_prereg_reissue(text, text, text, timestamp, text)',
    'public.expert_prereg_rollback(text, text, boolean)',
    'public.expert_prereg_settle(text, text)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fabrika_app') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO fabrika_app', f);
    END IF;
    -- NG-213 D-3: Supabase's default privileges grant EXECUTE on every NEW function to anon and
    -- authenticated; REVOKE ... FROM PUBLIC does not touch those grants.
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', f);
    END IF;
  END LOOP;
END $$;

-- prisma/rls.sql's NG-243 block (NG-392 version), byte for byte.
DO $$
BEGIN
  IF to_regclass('public."CookieConsentRecord"') IS NOT NULL THEN
    DROP POLICY IF EXISTS intake_no_update ON public."CookieConsentRecord";
    CREATE POLICY intake_no_update ON public."CookieConsentRecord" AS RESTRICTIVE FOR UPDATE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')))
      WITH CHECK (true);
    DROP POLICY IF EXISTS intake_no_delete ON public."CookieConsentRecord";
    CREATE POLICY intake_no_delete ON public."CookieConsentRecord" AS RESTRICTIVE FOR DELETE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')));
  END IF;
  IF to_regclass('public."PublicLead"') IS NOT NULL THEN
    DROP POLICY IF EXISTS intake_no_update ON public."PublicLead";
    CREATE POLICY intake_no_update ON public."PublicLead" AS RESTRICTIVE FOR UPDATE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')))
      WITH CHECK (true);
    DROP POLICY IF EXISTS intake_no_delete ON public."PublicLead";
    CREATE POLICY intake_no_delete ON public."PublicLead" AS RESTRICTIVE FOR DELETE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')));
  END IF;
  IF to_regclass('public."ExpertPreRegAttempt"') IS NOT NULL THEN
    DROP POLICY IF EXISTS intake_no_update ON public."ExpertPreRegAttempt";
    CREATE POLICY intake_no_update ON public."ExpertPreRegAttempt" AS RESTRICTIVE FOR UPDATE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')))
      WITH CHECK (true);
    DROP POLICY IF EXISTS intake_no_delete ON public."ExpertPreRegAttempt";
    CREATE POLICY intake_no_delete ON public."ExpertPreRegAttempt" AS RESTRICTIVE FOR DELETE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent'))
             OR "createdAt" < now() - interval '24 hours');
  END IF;
  IF to_regclass('public."ExpertPreRegistration"') IS NOT NULL THEN
    DROP POLICY IF EXISTS intake_no_update ON public."ExpertPreRegistration";
    CREATE POLICY intake_no_update ON public."ExpertPreRegistration" AS RESTRICTIVE FOR UPDATE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')))
      WITH CHECK (true);
    DROP POLICY IF EXISTS intake_no_delete ON public."ExpertPreRegistration";
    CREATE POLICY intake_no_delete ON public."ExpertPreRegistration" AS RESTRICTIVE FOR DELETE
      USING ((SELECT coalesce(current_setting('app.system_scope_purpose', true), '') NOT IN ('public-intake', 'cookie-consent')));
  END IF;
END $$;
