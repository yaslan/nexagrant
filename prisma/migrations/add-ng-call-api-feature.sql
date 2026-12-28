-- ─────────────────────────────────────────────────────────────────────────────
-- add-ng-call-api-feature.sql — NG-657 (Partner API call list becomes its own feature)
--
-- Purpose: /api/v1/calls moves from the feature `call_search` to `call_api`. The new code asks for
-- `call_api`; a catalogue without that row answers a paying or trialling tenant 403. Migrations
-- run BEFORE the new code on production (docs/RELEASE_CHECKLIST.md §3.1, §3.1b), so this file
-- gives the paid plans their row first and there is no window in which the API is closed to them.
--
-- The free tier's new `call_search` row is NOT written here, on purpose: the old code opens the
-- Partner API with `call_search`, so that row may only arrive after the new code is live. It comes
-- from `pnpm db:seed-nexagrant-catalog`.
--
-- Old code + this row: entitlementFor() ignores a feature key it does not know, nothing changes.
--
-- Data only, no DDL. On an empty catalogue (fresh database: migrations run before the seed) it
-- inserts nothing and the seed writes the same rows. Idempotent: an existing row, and its limit,
-- is left as it is.
-- The plan list equals the plans that hold `call_api` in prisma/seed-data/nexagrant-catalog.ts;
-- nexagrant-catalog.test.ts compares the two.
-- Rollback: prisma/migrations/add-ng-call-api-feature.down.sql, only AFTER the old code is back.
-- ─────────────────────────────────────────────────────────────────────────────

INSERT INTO "NgPlanFeature" ("planId", "featureKey", "limitValue")
SELECT p."id", 'call_api', NULL
  FROM "NgPlan" p
 WHERE p."id" IN ('ng-basic', 'ng-pro', 'ng-enterprise')
ON CONFLICT ("planId", "featureKey") DO NOTHING;
