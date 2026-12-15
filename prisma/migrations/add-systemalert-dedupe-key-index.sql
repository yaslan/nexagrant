-- ─────────────────────────────────────────────────────────────────────────────
-- add-systemalert-dedupe-key-index.sql — NG-551 (NG-534 review Ö-P1)
--
-- Purpose: a partial expression index for the dedupe-key lookup of recordAlert
-- (src/lib/observability/system-alert.ts, findOpenDuplicate). When an alert carries
-- `meta.alertDedupeKey` (e.g. `llm-call-cut:<module>:<purpose>:<UTC hour>`), the
-- lookup filters open rows of the source on that key. The first lookup of a new key
-- finds nothing, and without this index the planner walked SystemAlert_createdAt_idx
-- backwards through every row: measured on 100k rows, 100 040 rows removed by
-- filter, 2554 buffers, 48.9 ms, and linear in the table size. With it: Index Scan
-- on this index, 3 buffers, 0.044 ms (raw EXPLAIN in
-- docs/agent-results/REVIEW-NG551-crw-gnd.md, "Doğrulama maddeleri" 1).
--
-- Why `meta #> '{alertDedupeKey}'` (jsonb) and not `meta ->> 'alertDedupeKey'` (text):
-- the index expression has to be the one in the query, and the query is Prisma's.
-- `meta: { path: ['alertDedupeKey'], equals: key }` is sent as
--   ("meta" #> ARRAY[$3]::text[])::jsonb::jsonb = $4
-- which the planner folds to `(meta #> '{alertDedupeKey}'::text[]) = '"<key>"'::jsonb`.
-- A `->>` index is never chosen for it (measured: the same backward scan of
-- SystemAlert_createdAt_idx as without an index, 46 ms). The folding needs the parameters at plan time: @prisma/adapter-pg sends
-- unnamed statements (src/lib/db.ts gives it no statementNameGenerator), so every
-- execution is planned with its values. Named statements would allow a generic plan
-- in which ARRAY[$3] is not a constant and this index does not match.
--
-- Partial (`WHERE "resolvedAt" IS NULL`): only open rows are dedupe candidates, the
-- query says `"resolvedAt" IS NULL`, and resolved history stays out of the index.
-- Rows without a dedupe key index as NULL and are never looked up by key.
--
-- Not in schema.prisma: Prisma cannot express an expression index or a partial
-- index. `prisma db push` leaves it in place (it does not drop indexes it cannot
-- represent; `prisma migrate diff` shows no DROP for it, see
-- docs/agent-results/REVIEW-NG551-crw-gnd.md).
--
-- CONCURRENTLY: the build takes SHARE UPDATE EXCLUSIVE, so SystemAlert writes go on
-- while it builds. scripts/apply-migrations.sh runs each file with plain `psql -f`:
-- autocommit, no -1/--single-transaction, and this file has no BEGIN. CONCURRENTLY
-- cannot run inside a transaction block; do not wrap this file in one, or move the
-- statement into a DO. Live: docs/RELEASE_CHECKLIST.md §3.1 0d.
--
-- No RLS change: SystemAlert has no policies (docs/DATA_MODEL.md §1), and an index is
-- not row-visible data.
--
-- Idempotent: a second run changes nothing. An interrupted CONCURRENTLY build
-- (cancel, lock timeout, crash) leaves an INVALID index of this name behind;
-- IF NOT EXISTS alone would then keep the broken one and exit 0. Step 1 drops an
-- INVALID one first, so rerunning the file repairs it, and step 3 refuses to finish
-- unless a VALID index with exactly this definition exists.
-- Rollback: prisma/migrations/add-systemalert-dedupe-key-index.down.sql (drops the
-- index; no data changes either way).
-- ─────────────────────────────────────────────────────────────────────────────

-- 1. Drop a leftover INVALID build of this index (only that; a valid one stays).
--    \gexec runs the generated statement on its own, outside a transaction block.
SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %I.%I', n.nspname, c.relname)
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = current_schema()
   AND c.relname = 'SystemAlert_dedupeKey_open_idx'
   AND NOT i.indisvalid
\gexec

-- 2. Build it without blocking writes.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "SystemAlert_dedupeKey_open_idx"
  ON "SystemAlert" (("meta" #> '{alertDedupeKey}'), "createdAt")
  WHERE "resolvedAt" IS NULL;

-- 3. Postcondition: a valid, ready btree with exactly this expression, columns and
--    predicate. A same-named index with another definition would have been kept by
--    IF NOT EXISTS.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = 'SystemAlert_dedupeKey_open_idx'
       AND c.relnamespace = current_schema()::regnamespace
       AND i.indrelid = '"SystemAlert"'::regclass
       AND i.indisvalid AND i.indisready
       AND pg_get_indexdef(i.indexrelid) LIKE
           '%USING btree (((meta #> ''{alertDedupeKey}''::text[])), "createdAt") WHERE ("resolvedAt" IS NULL)'
  ) THEN
    RAISE EXCEPTION 'add-systemalert-dedupe-key-index: "SystemAlert_dedupeKey_open_idx" is missing, invalid or has another definition'
      USING HINT = 'Drop the index (DROP INDEX CONCURRENTLY) and run this file again.';
  END IF;
END
$$;
