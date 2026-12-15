import { test, expect } from '@playwright/test';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';
import tr from '../../messages/tr.json';

/**
 * NG-463 — the call detail window repeated the same deadline 24 times ("Aşama 1 … Aşama 24")
 * and labelled a single-stage call "2 Aşamalı". SEDIA repeats one date per budget action; the
 * window must show one "Son başvuru" row, the programme by name, and the two-stage label only
 * when the deadline model says so.
 *
 * `/api/cagrilar` is answered by `page.route`: one topic whose deadlines repeat one instant 24
 * times, the shape the old rows had in the database.
 */

const SHOTS = shotsDir('NG-463-fix');
const SEAT = { id: 'demo-user-superadmin', email: 'admin@yasinaslan.com.tr', tenantId: 'demo-tenant', role: 'SUPER_ADMIN' };
const TITLE = 'E2E NG-463: Heritage topic with repeated deadline';
const DEADLINE = '2027-09-23T17:00:00.000Z';

const REPEATED_TOPIC = {
  identifier: 'HORIZON-CL2-2027-01-HERITAGE-03',
  title: TITLE,
  status: 'FORTHCOMING',
  typeOfAction: 'HORIZON-RIA HORIZON Research and Innovation Actions',
  frameworkProgramme: '43108390',
  callIdentifier: 'HORIZON-CL2-2027-01',
  callTitle: 'Heritage',
  isLumpSum: false,
  isTwoStage: false,
  budgetPerProjectCents: 500000000,
  deadlines: Array.from({ length: 24 }, () => ({ stage: 1, at: DEADLINE, tz: 'Europe/Brussels' })),
  nextDeadlineAt: DEADLINE,
  plannedOpeningDate: '2026-12-08',
  ageInDays: -10,
  eligibility: { restricted: null, eligibleCountries: [], countriesExcluded: [], notes: '' },
  keywords: [],
  description: 'E2E fixture açıklaması — canlı SEDIA verisi değildir.',
  sourceUrl: 'https://ec.europa.eu/info/funding-tenders/opportunities/portal/screen/opportunities/topic-details/HORIZON-CL2-2027-01-HERITAGE-03',
};

test.describe('NG-463 — call detail deadline stages', () => {
  test('one date repeated 24 times shows one "Son başvuru" row, the programme name, and no two-stage label', async ({ page }) => {
    await page.route('**/api/cagrilar?**', (route) =>
      route.fulfill({ json: { success: true, totalResults: 1, pageNumber: 1, pageSize: 20, topics: [REPEATED_TOPIC] } }),
    );
    await signInAs(page, SEAT);
    await page.goto('/tr/main/calls');

    await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 30_000 });
    // The list badge comes from the deadline model, which is single-stage here.
    await expect(page.getByText(tr.callsPage.twoStage, { exact: true })).toHaveCount(0);

    await page.getByRole('button', { name: tr.callsPage.detailsButton }).first().click();

    const stages = page.getByTestId('topic-deadline-stages');
    await expect(stages).toBeVisible();
    await expect(stages.locator(':scope > div')).toHaveCount(1);
    await expect(stages).toContainText(tr.callsPage.finalDeadline);
    await expect(stages).not.toContainText('aşama');
    await expect(page.getByTestId('topic-programme')).toHaveText('Ufuk Avrupa (Horizon Europe)');
    await expect(page.getByTestId('topic-programme')).not.toHaveText('43108390');

    await page.screenshot({ path: `${SHOTS}/tr-detail-single-deadline.png`, fullPage: true, animations: 'disabled' });
  });
});
