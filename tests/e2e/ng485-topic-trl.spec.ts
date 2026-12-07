import { test, expect } from '@playwright/test';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';
import tr from '../../messages/tr.json';

/**
 * NG-485 — the call detail window said "Beklenen TRL: Bilinmiyor" although the call text states
 * "TRL 6-8". With no stored Topic.trl, the window now shows the range read from the call text.
 *
 * `/api/cagrilar` is answered by `page.route`: a CIRCBIO-like topic with no stored TRL, whose
 * description carries the TRL sentence. The fixture is not live SEDIA data.
 */

const SHOTS = shotsDir('NG-485-screenshots');
const SEAT = { id: 'demo-user-superadmin', email: 'admin@yasinaslan.com.tr', tenantId: 'demo-tenant', role: 'SUPER_ADMIN' };
const TITLE = 'E2E NG-485: Circular bio-based topic with TRL in the call text';
const DEADLINE = '2027-09-23T17:00:00.000Z';

const TRL_TOPIC = {
  identifier: 'HORIZON-CL6-2027-01-CIRCBIO-01-two-stage',
  title: TITLE,
  status: 'FORTHCOMING',
  typeOfAction: 'HORIZON-RIA HORIZON Research and Innovation Actions',
  frameworkProgramme: '43108390',
  callIdentifier: 'HORIZON-CL6-2027-01-CIRCBIO',
  callTitle: 'Circular bio-based economy',
  isLumpSum: false,
  isTwoStage: false,
  budgetPerProjectCents: 500000000,
  deadlines: [{ stage: 1, at: DEADLINE, tz: 'Europe/Brussels' }],
  nextDeadlineAt: DEADLINE,
  plannedOpeningDate: '2026-12-08',
  ageInDays: -10,
  eligibility: { restricted: null, eligibleCountries: [], countriesExcluded: [], notes: '' },
  keywords: [],
  description:
    'E2E fixture açıklaması — canlı SEDIA verisi değildir. Projelerin sonunda TRL 6-8 seviyesine ulaşması beklenmektedir.',
  sourceUrl: 'https://ec.europa.eu/info/funding-tenders/opportunities/portal/screen/opportunities/topic-details/HORIZON-CL6-2027-01-CIRCBIO-01-two-stage',
};

test.describe('NG-485 — expected TRL from the call text', () => {
  test('the detail window shows "6–8 (çağrı metninden)" when no Topic.trl is stored', async ({ page }) => {
    await page.route('**/api/cagrilar?**', (route) =>
      route.fulfill({ json: { success: true, totalResults: 1, pageNumber: 1, pageSize: 20, topics: [{ ...TRL_TOPIC, trl: null }] } }),
    );
    await signInAs(page, SEAT);
    await page.goto('/tr/main/calls');

    await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: tr.callsPage.detailsButton }).first().click();

    const trlCell = page.getByTestId('topic-trl');
    await expect(trlCell).toBeVisible();
    await expect(trlCell).toHaveText('6–8 (çağrı metninden)');

    await page.screenshot({ path: `${SHOTS}/tr-detail-trl-from-text.png`, fullPage: true, animations: 'disabled' });
  });
});
