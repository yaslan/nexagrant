import { test, expect, type Page, type Route } from '@playwright/test';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';
import tr from '../../messages/tr.json';

/**
 * NG-462 — the calls list ranks the rows of a search by relevance: an exact call code first, then
 * a code prefix, then a title match. The stub answers in the wrong order on purpose (the title
 * match first), so the test fails unless the page reorders the rows itself.
 */

const SHOTS = shotsDir('NG-462-screenshots');
const EMAIL = 'admin@yasinaslan.com.tr';
const SEAT = { id: 'demo-user-superadmin', email: EMAIL, tenantId: 'demo-tenant', role: 'SUPER_ADMIN' };
const CALLS_PATH = '/tr/main/calls';
const T = tr.callsPage;

const CALL_CODE = 'HORIZON-CL5-2027-D3-01';
const TITLE_MATCH = `Başlıkta ${CALL_CODE} geçen çağrı`;
const CODE_MATCH = 'Kod tam eşleşen konu';

/** Title match first, exact call-code match last: the order SEDIA may send. */
const ANSWER = {
  success: true,
  totalResults: 2,
  pageNumber: 1,
  pageSize: 20,
  translated: true,
  topics: [
    { identifier: 'OTHER-2027-1', title: TITLE_MATCH, status: 'OPEN', deadlines: [] },
    {
      identifier: `${CALL_CODE}-05`,
      callIdentifier: CALL_CODE,
      title: CODE_MATCH,
      status: 'OPEN',
      deadlines: [],
    },
  ],
};

async function stubSearch(page: Page) {
  const seen: URLSearchParams[] = [];
  await page.route('**/api/cagrilar?**', async (route: Route) => {
    seen.push(new URL(route.request().url()).searchParams);
    await route.fulfill({ json: ANSWER });
  });
  return seen;
}

test.describe('calls page — relevance order (NG-462)', () => {
  test('a call-code search puts the exact code match first, and a column sort can be reset', async ({ page }) => {
    const seen = await stubSearch(page);
    await signInAs(page, SEAT);
    await page.goto(`${CALLS_PATH}?q=${encodeURIComponent(CALL_CODE)}`);
    await page.waitForURL((url) => url.pathname === CALLS_PATH, { timeout: 30_000 });

    // The search text went to the route as typed.
    await expect.poll(() => seen.some((p) => p.get('q') === CALL_CODE)).toBe(true);

    // Relevance is the default for a search: the exact call-code row is the first row.
    const rows = page.locator('tbody tr');
    await expect(rows.first()).toContainText(CODE_MATCH, { timeout: 30_000 });
    await expect(rows.nth(1)).toContainText(TITLE_MATCH);
    await expect(page.getByTestId('calls-sort-relevance')).toHaveCount(0);
    // NG-462 K-2: relevance covers this page only, and the page says so.
    await expect(page.getByTestId('calls-sort-relevance-scope')).toContainText(tr.callsPage.sortRelevanceScope);
    await page.screenshot({ path: `${SHOTS}/01-relevance-code-first.png` });

    // A picked column sort replaces relevance and offers the way back.
    await page.getByText(T.colTopic, { exact: true }).click();
    await expect(page.getByTestId('calls-sort-relevance')).toBeVisible();
    await expect(rows.first()).toContainText(TITLE_MATCH);

    await page.getByTestId('calls-sort-relevance').click();
    await expect(page.getByTestId('calls-sort-relevance')).toHaveCount(0);
    await expect(rows.first()).toContainText(CODE_MATCH);
    await page.screenshot({ path: `${SHOTS}/02-relevance-reset.png` });
  });
});
