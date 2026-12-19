import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { evidenceTenant } from './fixtures/evidence-tenant';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * NG-588 — verifying a document and changing its category from the inspection drawer.
 *
 *  1. A scanned (CLEAN) balance sheet is UNVERIFIED and the core list says the financial
 *     document is missing. The owner verifies it: the badge turns valid, the row records who and
 *     when, and the core list drops the financial entry — without a reload.
 *  2. After a reload the decision is still there; "Undo decision" returns it to UNVERIFIED and
 *     clears the verifier.
 *  3. Verified again and moved to "Personel & CV": the category is part of what was verified, so the
 *     row returns to UNVERIFIED (M-2); the financial entry comes back and the kind follows.
 *  4. A file whose scan is still PENDING cannot be verified.
 *
 * Rows carry an object key but no object: verification reads the scan state, not the file.
 */

const SHOTS = shotsDir('NG-588-screenshots');
const tenant = evidenceTenant('verify');
const TENANT_ID = tenant.tenantId;
const FINANCIAL_MISSING = 'Son Yıl Bilanço / Bağımsız Denetim';

const CLEAN_ROW = {
  id: 'ev-verify-ng588-clean',
  tenantId: TENANT_ID,
  kind: 'financial',
  category: 'CAT-02',
  title: 'Bilanço 2025 NG-588',
  body: '',
  status: 'UNVERIFIED',
  r2ObjectKey: `tenants/${TENANT_ID}/ng588/clean.pdf`,
  fileName: 'clean.pdf',
  scanStatus: 'CLEAN' as const,
};

const PENDING_ROW = {
  id: 'ev-verify-ng588-pending',
  tenantId: TENANT_ID,
  kind: 'certificate',
  category: 'CAT-03',
  title: 'Taranmamış Sertifika NG-588',
  body: '',
  status: 'UNVERIFIED',
  r2ObjectKey: `tenants/${TENANT_ID}/ng588/pending.pdf`,
  fileName: 'pending.pdf',
  scanStatus: 'PENDING' as const,
};

test.beforeAll(async () => {
  await tenant.setup();
  await prisma.evidence.createMany({ data: [CLEAN_ROW, PENDING_ROW] });
});

test.afterAll(async () => {
  await tenant.teardown();
  await prisma.$disconnect();
});

async function signIn(page: Page) {
  await signInAs(page, { id: tenant.userId, email: tenant.email, tenantId: TENANT_ID, role: 'TENANT_OWNER' });
  await page.goto(tenant.evidenceUrl);
  await page.waitForURL(`**${tenant.evidenceUrl}`, { timeout: 30_000 });
  await expectHydrated(page.getByRole('button', { name: /Belge Yükle|Upload/ }).first());
}

async function openDrawer(page: Page, title: string) {
  const heading = page.getByRole('heading', { name: title });
  await expect(heading).toBeVisible({ timeout: 30_000 });
  const card = heading.locator('xpath=ancestor::*[.//button[contains(., "İncele")]][1]');
  await card.getByRole('button', { name: /İncele/ }).click();
  await expect(page.getByTestId('evidence-verification')).toBeVisible();
}

const row = (id: string) =>
  prisma.evidence.findFirst({
    where: { id, tenantId: TENANT_ID },
    select: { status: true, verifiedBy: true, verifiedAt: true, category: true, kind: true },
  });

test('the owner verifies a document, undoes the decision, and a category change resets it', async ({ page }) => {
  await signIn(page);
  const missing = page.getByTestId('evidence-missing-core-doc');
  await expect(missing.filter({ hasText: FINANCIAL_MISSING })).toHaveCount(1);
  const scoreBefore = Number(await page.getByTestId('evidence-health-score').getAttribute('data-score'));

  await openDrawer(page, CLEAN_ROW.title);
  const panel = page.getByTestId('evidence-verification');
  await expect(panel.getByTestId('evidence-badge')).toHaveAttribute('data-badge-kind', 'UNVERIFIED');
  await expect(page.getByTestId('evidence-verified-at')).toHaveText('Henüz kimse bu belgeyi kontrol etmedi.');
  await page.screenshot({ path: `${SHOTS}/01-unverified.png`, fullPage: true });

  // 1. Verify.
  await page.getByTestId('evidence-verify').click();
  await expect(panel.getByTestId('evidence-badge')).toHaveAttribute('data-badge-kind', 'VALID');
  await expect(page.getByTestId('evidence-verified-at')).toContainText('Doğrulandı:');
  await expect(page.getByTestId('evidence-doc-error')).toHaveCount(0);
  await expect(missing.filter({ hasText: FINANCIAL_MISSING })).toHaveCount(0);
  await expect
    .poll(async () => Number(await page.getByTestId('evidence-health-score').getAttribute('data-score')))
    .toBeGreaterThan(scoreBefore);
  const verified = await row(CLEAN_ROW.id);
  expect(verified).toMatchObject({ status: 'VALID', verifiedBy: tenant.userId });
  expect(verified?.verifiedAt).toBeInstanceOf(Date);
  await page.screenshot({ path: `${SHOTS}/02-verified.png`, fullPage: true });

  // 2. Read back from the server, not from the drawer's state; then undo.
  await page.reload();
  await expectHydrated(page.getByRole('button', { name: /Belge Yükle|Upload/ }).first());
  await openDrawer(page, CLEAN_ROW.title);
  const badge = () => page.getByTestId('evidence-verification').getByTestId('evidence-badge');
  await expect(badge()).toHaveAttribute('data-badge-kind', 'VALID');
  await page.getByTestId('evidence-reset').click();
  await expect(badge()).toHaveAttribute('data-badge-kind', 'UNVERIFIED');
  await expect.poll(() => row(CLEAN_ROW.id)).toMatchObject({ status: 'UNVERIFIED', verifiedBy: null, verifiedAt: null });

  // 3. Verify again, then move it out of CAT-02: the decision is undone and the financial entry is back.
  await page.getByTestId('evidence-verify').click();
  await expect(badge()).toHaveAttribute('data-badge-kind', 'VALID');
  await expect(missing.filter({ hasText: FINANCIAL_MISSING })).toHaveCount(0);
  await page.getByTestId('evidence-category-select').selectOption('CAT-08');
  await expect
    .poll(() => row(CLEAN_ROW.id))
    .toMatchObject({ category: 'CAT-08', kind: 'personnel', status: 'UNVERIFIED', verifiedBy: null, verifiedAt: null });
  await expect(badge()).toHaveAttribute('data-badge-kind', 'UNVERIFIED');
  await expect(missing.filter({ hasText: FINANCIAL_MISSING })).toHaveCount(1);
  await page.screenshot({ path: `${SHOTS}/03-category-changed.png`, fullPage: true });
});

test('a file whose virus scan is not clean cannot be verified', async ({ page }) => {
  await signIn(page);
  await openDrawer(page, PENDING_ROW.title);
  await expect(page.getByTestId('evidence-verify')).toBeDisabled();
  await expect(page.getByTestId('evidence-verification')).toContainText('virüs taraması henüz temiz sonuçlanmadı');
  await page.screenshot({ path: `${SHOTS}/04-scan-pending.png`, fullPage: true });
  expect(await row(PENDING_ROW.id)).toMatchObject({ status: 'UNVERIFIED', verifiedBy: null });
});
