import { test, expect, type Page, type Route } from '@playwright/test';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';
import tr from '../../messages/tr.json';
import en from '../../messages/en.json';

/**
 * NG-404 — the in-app call list (`/{locale}/main/calls`) must not show a call whose deadline
 * has passed as OPEN, and must say "budget unknown" instead of "0 EUR" when no budget is published.
 * The public list got the same rule in NG-45 (#481); this page reuses `effectiveTopicStatus`
 * and `budgetDisplay` from `src/lib/call-display.ts`.
 *
 * `/api/cagrilar` is answered by `page.route`, so the two rows are exact: one with a deadline in
 * 2020 that SEDIA still labels OPEN and no budget, one open until 2099 with a budget.
 */

// The evidence folder of this run (the empty-page follow-up, NG-404-de-gnd-4). Round 1
// (`NG-404-screenshots`) and round 2 (`NG-404-screenshots-2`) stay as they were committed: evidence
// is written once, a new run gets a new folder.
// Written only with E2E_SHOTS_ROOT=docs/agent-results.
const SHOTS = shotsDir('NG-404-screenshots-3');
const EMAIL = 'admin@yasinaslan.com.tr';
// Same seeded platform-admin seat as calls-sedia-status.spec.ts (minted cookie, see that file).
const SEAT = { id: 'demo-user-superadmin', email: EMAIL, tenantId: 'demo-tenant', role: 'SUPER_ADMIN' };

const PAST_TITLE = 'E2E NG-404: geçmiş son başvuru, bütçe yok';
const FUTURE_TITLE = 'E2E NG-404: açık çağrı, bütçeli';
const NULL_BUDGET_TITLE = 'E2E NG-404: açık çağrı, bütçe hiç yayımlanmamış';

const TOPICS = {
  success: true,
  totalResults: 3,
  pageNumber: 1,
  pageSize: 20,
  topics: [
    {
      identifier: 'E2E-NG404-PAST',
      title: PAST_TITLE,
      status: 'OPEN',
      typeOfAction: 'RIA',
      frameworkProgramme: '43108390',
      callIdentifier: 'E2E-NG404',
      callTitle: 'NG-404 fixture',
      isLumpSum: false,
      isTwoStage: false,
      budgetPerProjectCents: 0,
      deadlines: [{ stage: 1, at: '2020-01-15T16:00:00.000Z', tz: 'Europe/Brussels' }],
      nextDeadlineAt: '2020-01-15T16:00:00.000Z',
      keywords: [],
      sourceUrl: 'https://example.invalid/past',
    },
    {
      identifier: 'E2E-NG404-FUTURE',
      title: FUTURE_TITLE,
      status: 'OPEN',
      typeOfAction: 'RIA',
      frameworkProgramme: '43108390',
      callIdentifier: 'E2E-NG404',
      callTitle: 'NG-404 fixture',
      isLumpSum: false,
      isTwoStage: false,
      budgetPerProjectCents: 500000000,
      deadlines: [{ stage: 1, at: '2099-06-15T16:00:00.000Z', tz: 'Europe/Brussels' }],
      nextDeadlineAt: '2099-06-15T16:00:00.000Z',
      keywords: [],
      sourceUrl: 'https://example.invalid/future',
    },
    {
      // No budget published at all: SEDIA sends null, not 0 (K3-5).
      identifier: 'E2E-NG404-NULL-BUDGET',
      title: NULL_BUDGET_TITLE,
      status: 'OPEN',
      typeOfAction: 'RIA',
      frameworkProgramme: '43108390',
      callIdentifier: 'E2E-NG404',
      callTitle: 'NG-404 fixture',
      isLumpSum: false,
      isTwoStage: false,
      budgetPerProjectCents: null,
      deadlines: [{ stage: 1, at: '2099-07-15T16:00:00.000Z', tz: 'Europe/Brussels' }],
      nextDeadlineAt: '2099-07-15T16:00:00.000Z',
      keywords: [],
      sourceUrl: 'https://example.invalid/null-budget',
    },
  ],
};

async function openCalls(page: Page, locale: 'tr' | 'en') {
  await page.route('**/api/cagrilar?**', (route: Route) => route.fulfill({ json: TOPICS }));
  await signInAs(page, SEAT);
  await page.goto(`/${locale}/main/calls`);
  await page.waitForURL(`**/${locale}/main/calls`, { timeout: 30_000 });
  await expect(page.getByText(FUTURE_TITLE, { exact: true })).toBeVisible({ timeout: 30_000 });
}

test.describe('in-app calls list — NG-404 deadline and budget rules', () => {
  test('TR: passed deadline reads KAPANDI, no budget reads "Bütçe bilinmiyor", Brussels time shown', async ({ page }) => {
    await openCalls(page, 'tr');
    const T = tr.callsPage;

    const pastRow = page.getByRole('row').filter({ hasText: PAST_TITLE });
    await expect(pastRow.getByText(T.statusClosed, { exact: true })).toBeVisible();
    await expect(pastRow.getByText(T.statusOpen, { exact: true })).toHaveCount(0);
    await expect(pastRow).toContainText(T.budgetUnknown);
    await expect(pastRow).not.toContainText('0 €');
    await expect(pastRow).toContainText(T.brusselsTime);

    const futureRow = page.getByRole('row').filter({ hasText: FUTURE_TITLE });
    await expect(futureRow.getByText(T.statusOpen, { exact: true })).toBeVisible();
    await expect(futureRow).toContainText(T.brusselsTime);

    // A null budget (not published) reads as unknown, never as "0 €".
    const nullBudgetRow = page.getByRole('row').filter({ hasText: NULL_BUDGET_TITLE });
    await expect(nullBudgetRow).toContainText(T.budgetUnknown);
    await expect(nullBudgetRow).not.toContainText('0 €');

    await page.screenshot({ path: `${SHOTS}/01-calls-app-tr.png`, fullPage: true });
  });

  test('EN: passed deadline reads CLOSED, budget unknown, Brussels time shown', async ({ page }) => {
    await openCalls(page, 'en');
    const T = en.callsPage;

    const pastRow = page.getByRole('row').filter({ hasText: PAST_TITLE });
    await expect(pastRow.getByText(T.statusClosed, { exact: true })).toBeVisible();
    await expect(pastRow).toContainText(T.budgetUnknown);
    await expect(pastRow).toContainText(T.brusselsTime);

    const futureRow = page.getByRole('row').filter({ hasText: FUTURE_TITLE });
    await expect(futureRow.getByText(T.statusOpen, { exact: true })).toBeVisible();

    await page.screenshot({ path: `${SHOTS}/02-calls-app-en.png`, fullPage: true });
  });

  // NG-404 PR#486-K1: the last page is empty after the deadline filter, and "Next" is disabled.
  // The hint "check the next pages" must not show there; the plain "no results" message does.
  test('TR: empty LAST page shows plain "no results", and Next is disabled', async ({ page }) => {
    // 25 hits at 20 per page = 2 pages. Page 1 has the fixture rows; page 2 is empty after the filter.
    await page.route('**/api/cagrilar?**', (route: Route) => {
      const pageParam = new URL(route.request().url()).searchParams.get('page');
      const onLastPage = pageParam === '2';
      return route.fulfill({
        json: {
          success: true,
          totalResults: 25,
          totalIsUpperBound: true,
          pageNumber: onLastPage ? 2 : 1,
          pageSize: 20,
          topics: onLastPage ? [] : TOPICS.topics,
        },
      });
    });
    await signInAs(page, SEAT);
    await page.goto('/tr/main/calls');
    await page.waitForURL('**/tr/main/calls', { timeout: 30_000 });
    const T = tr.callsPage;
    await expect(page.getByText(FUTURE_TITLE, { exact: true })).toBeVisible({ timeout: 30_000 });

    await page.getByRole('button', { name: new RegExp(`${T.next}`) }).click();
    await expect(page.getByText(`2 / 2`, { exact: true })).toBeVisible({ timeout: 30_000 });

    await expect(page.getByText(T.noResults, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('calls-empty-page-more-ahead')).toHaveCount(0);
    await expect(page.getByText(T.noResultsOnPageMoreAhead, { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: new RegExp(`${T.next}`) })).toBeDisabled();
    await page.screenshot({ path: `${SHOTS}/04-calls-app-last-page-empty-tr.png`, fullPage: true });
  });

  // NG-404 PR#486-K1: a middle page, empty after the deadline filter, with rows further on.
  test('TR: empty page with past-deadline rows explains the page, not "no results"', async ({ page }) => {
    await page.route('**/api/cagrilar?**', (route: Route) =>
      route.fulfill({ json: { success: true, totalResults: 500, totalIsUpperBound: true, pageNumber: 2, pageSize: 20, topics: [] } }),
    );
    await signInAs(page, SEAT);
    await page.goto('/tr/main/calls');
    await page.waitForURL('**/tr/main/calls', { timeout: 30_000 });
    const T = tr.callsPage;

    const cell = page.getByTestId('calls-empty-page-more-ahead');
    await expect(cell).toHaveText(T.noResultsOnPageMoreAhead, { timeout: 30_000 });
    await expect(page.getByText(T.noResults, { exact: true })).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/03-calls-app-empty-page-tr.png`, fullPage: true });
  });

  test('TR: a real zero result keeps the plain "no results" message', async ({ page }) => {
    await page.route('**/api/cagrilar?**', (route: Route) =>
      route.fulfill({ json: { success: true, totalResults: 0, totalIsUpperBound: false, pageNumber: 1, pageSize: 20, topics: [] } }),
    );
    await signInAs(page, SEAT);
    await page.goto('/tr/main/calls');
    await page.waitForURL('**/tr/main/calls', { timeout: 30_000 });
    const T = tr.callsPage;

    await expect(page.getByText(T.noResults, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('calls-empty-page-more-ahead')).toHaveCount(0);
  });
});
