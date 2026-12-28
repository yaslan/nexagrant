-- Run with scripts/apply-migrations.sh --down <this file>; plain psql stops here (İNCELEME-115 Ö-2).
\set ON_ERROR_STOP on
\ir ../migration-down-guard.sql

-- Rollback of add-ng-call-api-feature.sql (NG-657). LAST step of the rollback, after the old code
-- is live: while the new code runs, removing these rows closes /api/v1/calls to paying tenants.
-- Optional: the old code ignores the rows. Order: docs/RELEASE_CHECKLIST.md §3.1b.
--
-- Refuses while ng-free still holds `call_search`: that row has to go BEFORE the old code comes
-- back (the old code opens the Partner API with it), so finding it here means that step was missed.
-- Idempotent.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "NgPlanFeature" WHERE "planId" = 'ng-free' AND "featureKey" = 'call_search') THEN
    RAISE EXCEPTION 'ng-free still holds call_search: the old code opens the Partner API to the free tier with it; delete that row first (docs/RELEASE_CHECKLIST.md 3.1b, rollback step 1)';
  END IF;
END $$;

DELETE FROM "NgPlanFeature" WHERE "featureKey" = 'call_api';
