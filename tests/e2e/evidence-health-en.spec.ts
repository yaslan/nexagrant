import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { evidenceTenant } from './fixtures/evidence-tenant';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * NG-596 — the Evidence Pack health block follows the UI locale.
 *
 * The score carries keys (CORPORATE_IDENTITY, SME_DECLARATION, …); the words come from the
 * catalog. With no documents, the English page must list the four core documents and the
 * recommendation in English, and must not show the Turkish labels the score used to hard-code.
 */

const SHOTS = shotsDir('NG-596-screenshots');
const tenant = evidenceTenant('health-en');
const TENANT_ID = tenant.tenantId;

test.beforeAll(async () => {
  await tenant.setup();
});

test.afterAll(async () => {
  await tenant.teardown();
  await prisma.$disconnect();
});

test('the English Evidence Pack lists core documents and the recommendation in English', async ({ page }) => {
  await signInAs(page, { id: tenant.userId, email: tenant.email, tenantId: TENANT_ID, role: 'TENANT_OWNER' });
  const url = tenant.evidenceUrl.replace('/tr/', '/en/');
  await page.goto(url);
  await page.waitForURL(`**${url}`, { timeout: 30_000 });
  await expectHydrated(page.getByRole('button', { name: /Upload/ }).first());

  await expect(page.getByText('No evidence documents uploaded yet.')).toBeVisible();

  const missing = page.getByTestId('evidence-missing-core-doc');
  await expect(missing).toHaveCount(4);
  await expect(missing.filter({ hasText: 'Trade Registry / Activity Cert' })).toHaveCount(1);
  await expect(missing.filter({ hasText: 'SME Declaration' })).toHaveCount(1);
  await expect(missing.filter({ hasText: 'Audit Balance Sheet' })).toHaveCount(1);
  await expect(missing.filter({ hasText: 'Gender Equality Plan (GEP)' })).toHaveCount(1);

  // The Turkish labels the score used to hard-code must not appear on the English page.
  await expect(page.getByText('Ticaret Sicil / Faaliyet Belgesi')).toHaveCount(0);
  await expect(page.getByText('Son Yıl Bilanço / Bağımsız Denetim')).toHaveCount(0);

  await page.screenshot({ path: `${SHOTS}/01-en-core-docs.png`, fullPage: true });
});
