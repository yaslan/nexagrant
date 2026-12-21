import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { evidenceTenant } from './fixtures/evidence-tenant';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * NG-589 + NG-603 R-1, in a real browser against the real server and database.
 *
 * - NG-603 R-1 (decision A): a legacy row whose status column says VALID but which nobody is on
 *   record as verifying (verifiedAt null) is painted "Doğrulanmamış", not "Geçerli".
 * - NG-589: the upload modal opens with no category; the upload button stays disabled until
 *   one is chosen; the row then carries the chosen code and the kind that belongs to it.
 */

const SHOTS = process.env.EVIDENCE_SHOTS ?? shotsDir('NG-603-screenshots');
const tenant = evidenceTenant('ng603');
const TENANT_ID = tenant.tenantId;

const LEGACY_VALID_ROW = {
  id: 'ev-ng603-legacy-valid',
  tenantId: TENANT_ID,
  kind: 'certificate',
  category: 'CAT-03',
  title: 'NG603 Eski Geçerli Belge',
  body: '',
  status: 'VALID',
  verifiedAt: null,
};

const UPLOAD_FILE = {
  name: 'ng603-kategori.pdf',
  mimeType: 'application/pdf',
  buffer: Buffer.from('%PDF-1.4\n% ng603\n%%EOF\n'),
};

test.beforeAll(async () => {
  await tenant.setup();
  await prisma.evidence.deleteMany({ where: { id: LEGACY_VALID_ROW.id } });
  await prisma.evidence.create({ data: LEGACY_VALID_ROW });
});

test.afterAll(async () => {
  await tenant.teardown();
  await prisma.$disconnect();
});

async function signIn(page: import('@playwright/test').Page) {
  await signInAs(page, { id: 'ev-ng603-e2e-user', email: tenant.email, tenantId: TENANT_ID, role: 'TENANT_OWNER' });
  await page.goto(tenant.evidenceUrl);
  await page.waitForURL(`**${tenant.evidenceUrl}`, { timeout: 30_000 });
  await expectHydrated(page.getByRole('button', { name: /Belge Yükle|Upload/ }).first());
}

test('NG-603 R-1: a VALID row with no verifiedAt is shown as Doğrulanmamış', async ({ page }) => {
  await signIn(page);
  const title = page.getByRole('heading', { name: LEGACY_VALID_ROW.title });
  await expect(title).toBeVisible({ timeout: 15_000 });
  await title.scrollIntoViewIfNeeded();

  const badge = page.getByTestId('evidence-badge');
  await expect(badge).toHaveCount(1);
  await expect(badge).toHaveAttribute('data-badge-kind', 'UNVERIFIED');
  await expect(badge).toHaveText('Doğrulanmamış');
  await page.screenshot({ path: `${SHOTS}/01-legacy-valid-unverified.png`, fullPage: true });
});

test('NG-589: no upload without a category; the chosen one is stored with its kind', async ({ page }) => {
  await signIn(page);

  await page.getByRole('button', { name: /Yeni Belge Yükle/ }).first().click();
  const select = page.getByTestId('evidence-upload-category');
  const submit = page.getByTestId('evidence-upload-submit');
  await expect(select).toHaveValue('');
  await expect(select.locator('option:checked')).toHaveText('Kategori seç');

  await page.locator('input[type="file"]').setInputFiles(UPLOAD_FILE);
  await expect(submit).toBeDisabled();
  await page.screenshot({ path: `${SHOTS}/02-upload-no-category.png`, fullPage: true });
  expect(await prisma.evidence.count({ where: { tenantId: TENANT_ID, fileName: UPLOAD_FILE.name } })).toBe(0);

  await select.selectOption('CAT-05');
  await expect(submit).toBeEnabled();
  await submit.click();

  const title = UPLOAD_FILE.name.replace(/\.[^/.]+$/, '');
  await expect(page.getByText(title).first()).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: `${SHOTS}/03-uploaded-cat-05.png`, fullPage: true });

  const row = await prisma.evidence.findFirst({
    where: { tenantId: TENANT_ID, fileName: UPLOAD_FILE.name },
    select: { category: true, kind: true, status: true },
  });
  expect(row).toEqual({ category: 'CAT-05', kind: 'performance', status: 'UNVERIFIED' });
});
