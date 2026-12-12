-- ─────────────────────────────────────────────────────────────────────────────
-- add-audit-event-target-index.sql — NG-544 (NG-502 follow-up)
--
-- Purpose: an index on "AuditEvent" ("target", "createdAt"). The opt-out lookups
-- read AuditEvent by `target` (src/lib/email/opt-out-store.ts: optedOutIn on dev;
-- newestStateAt and the replay check of NG-502 Ö-1). Without it every lookup was a
-- sequential scan of the whole table, and the table is append-only (no retention,
-- docs/DATA_MODEL.md §7), so the cost only grows. Measured on 200k rows: Parallel
-- Seq Scan, 3993 buffers, 10–16 ms → Bitmap Index Scan on this index, ≤ 6 buffers,
-- < 0.1 ms (docs/agent-results/NG-544-be-gnd.md).
--
-- Name and columns are the ones `prisma db push` gives @@index([target, createdAt])
-- in schema.prisma, so db push finds it in place and builds nothing.
--
-- CONCURRENTLY: the build takes SHARE UPDATE EXCLUSIVE, so AuditEvent writes (every
-- audit trail in the app) go on while it builds. That works here because
-- scripts/apply-migrations.sh runs each file with plain `psql -f`: autocommit, no
-- -1/--single-transaction, and this file has no BEGIN. CONCURRENTLY cannot run inside
-- a transaction block; do not wrap this file in one, or move the statement into a DO.
-- On live it must run BEFORE `prisma db push` (§3.1 step 1): db push would otherwise
-- build the same index without CONCURRENTLY, holding a SHARE lock that blocks every
-- AuditEvent insert for the length of the build. docs/RELEASE_CHECKLIST.md §3.1 0c.
--
-- No RLS change: an index is not row-visible data, the build reads every row whatever
-- the policies are, and the existing tenant_or_shared policy still filters the reads.
--
-- Idempotent: a second run, or a run after `prisma db push`, changes nothing.
-- An interrupted CONCURRENTLY build (cancel, lock timeout, crash) leaves an INVALID
-- index of this name behind; IF NOT EXISTS alone would then keep the broken one and
-- exit 0. Step 1 drops an INVALID one first, so rerunning the file repairs it, and
-- step 3 refuses to finish unless a VALID index on exactly these columns exists.
-- Rollback: prisma/migrations/add-audit-event-target-index.down.sql (drops the index;
-- no data changes either way).
-- ─────────────────────────────────────────────────────────────────────────────

-- 1. Drop a leftover INVALID build of this index (only that; a valid one stays).
--    \gexec runs the generated statement on its own, outside a transaction block.
SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %I.%I', n.nspname, c.relname)
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = current_schema()
   AND c.relname = 'AuditEvent_target_createdAt_idx'
   AND NOT i.indisvalid
\gexec

-- 2. Build it without blocking writes.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "AuditEvent_target_createdAt_idx"
  ON "AuditEvent" ("target", "createdAt");

-- 3. Postcondition: a valid, ready btree on ("target", "createdAt") of "AuditEvent".
--    A same-named index with other columns would have been kept by IF NOT EXISTS.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = 'AuditEvent_target_createdAt_idx'
       AND c.relnamespace = current_schema()::regnamespace
       AND i.indrelid = '"AuditEvent"'::regclass
       AND i.indisvalid AND i.indisready
       AND pg_get_indexdef(i.indexrelid) LIKE '%USING btree (target, "createdAt")'
  ) THEN
    RAISE EXCEPTION 'add-audit-event-target-index: "AuditEvent_target_createdAt_idx" is missing, invalid or not on (target, "createdAt")'
      USING HINT = 'Drop the index (DROP INDEX CONCURRENTLY) and run this file again.';
  END IF;
END
$$;
