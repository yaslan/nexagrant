import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { evidenceTenant } from './fixtures/evidence-tenant';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * NG-468 (K-590630 = C) — organisation type on an Evidence record, happy path.
 *
 *  1. A row from before the column has no type: the drawer says "Belirtilmemiş" with no source.
 *     A member picks one; the row is written as USER and survives a reload.
 *  2. A new upload of a tenant whose PIC matches a CordisOrganization starts with the type that
 *     row's CORDIS participant type maps to (HES → UNIVERSITY), marked CORDIS.
 *  3. The member corrects the CORDIS value; it becomes USER.
 *
 * The CORDIS row uses a PIC no real organisation has (CORDIS PICs are nine digits without a
 * leading zero; this one starts with 0) and is removed after the spec.
 */

const SHOTS = shotsDir('NG-468-screenshots');
const tenant = evidenceTenant('orgtype');
const TENANT_ID = tenant.tenantId;
const PIC = '046800468';

const OLD_ROW = {
  id: 'ev-orgtype-ng468-old',
  tenantId: TENANT_ID,
  kind: 'certificate',
  category: 'CAT-03',
  title: 'Kurum Tipi Belirtilmemiş Belge',
  body: '',
  status: 'UNVERIFIED',
};

const UPLOAD_FILE = {
  name: 'kurum-tipi-ng468.pdf',
  mimeType: 'application/pdf',
  buffer: Buffer.from('%PDF-1.4\n% ng468 org type\n%%EOF\n'),
};
const UPLOAD_TITLE = UPLOAD_FILE.name.replace(/\.[^/.]+$/, '');

test.beforeAll(async () => {
  await tenant.setup();
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: PIC } });
  await prisma.cordisOrganization.create({
    data: { organisationId: PIC, name: 'NG-468 e2e university (internal)', activityType: 'HES', sme: false, country: 'TR' },
  });
  await prisma.tenant.update({ where: { id: TENANT_ID }, data: { pic: PIC } });
  await prisma.evidence.deleteMany({ where: { id: OLD_ROW.id } });
  await prisma.evidence.create({ data: OLD_ROW });
});

test.afterAll(async () => {
  await tenant.teardown();
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: PIC } });
  await prisma.$disconnect();
});

async function signIn(page: Page) {
  await signInAs(page, { id: tenant.userId, email: tenant.email, tenantId: TENANT_ID, role: 'TENANT_OWNER' });
  await page.goto(tenant.evidenceUrl);
  await page.waitForURL(`**${tenant.evidenceUrl}`, { timeout: 30_000 });
  await expectHydrated(page.getByRole('button', { name: /Belge Yükle|Upload/ }).first());
}

/** Opens the inspection drawer of the card whose heading is `title`. */
async function openDrawer(page: Page, title: string) {
  const heading = page.getByRole('heading', { name: title });
  await expect(heading).toBeVisible({ timeout: 30_000 });
  const card = heading.locator('xpath=ancestor::*[.//button[contains(., "İncele")]][1]');
  await card.getByRole('button', { name: /İncele/ }).click();
  await expect(page.getByTestId('evidence-org-type')).toBeVisible();
}

async function closeDrawer(page: Page) {
  await page.getByRole('button', { name: '✕' }).click();
  await expect(page.getByTestId('evidence-org-type')).toHaveCount(0);
}

test('a document without a type shows "not stated" and keeps the type a member picks', async ({ page }) => {
  await signIn(page);
  await openDrawer(page, OLD_ROW.title);

  const select = page.getByTestId('evidence-org-type-select');
  const source = page.getByTestId('evidence-org-type-source');
  await expect(select).toHaveValue('');
  await expect(select.locator('option:checked')).toHaveText('Belirtilmemiş');
  await expect(source).toHaveAttribute('data-source', 'NONE');
  await page.screenshot({ path: `${SHOTS}/01-not-stated.png`, fullPage: true });

  await select.selectOption('NGO');
  await expect(source).toHaveAttribute('data-source', 'USER');
  await expect(source).toHaveText('Kullanıcı seçti');
  await expect(page.getByTestId('evidence-org-type-error')).toHaveCount(0);

  await expect
    .poll(async () =>
      prisma.evidence.findFirst({ where: { id: OLD_ROW.id, tenantId: TENANT_ID }, select: { orgType: true, orgTypeSource: true } }),
    )
    .toEqual({ orgType: 'NGO', orgTypeSource: 'USER' });

  // Read back from the server, not from the drawer's state.
  await page.reload();
  await expectHydrated(page.getByRole('button', { name: /Belge Yükle|Upload/ }).first());
  await openDrawer(page, OLD_ROW.title);
  await expect(page.getByTestId('evidence-org-type-select')).toHaveValue('NGO');
  await expect(page.getByTestId('evidence-org-type-source')).toHaveAttribute('data-source', 'USER');
  await page.screenshot({ path: `${SHOTS}/02-user-chosen.png`, fullPage: true });
});

test('an upload takes the CORDIS type of the tenant PIC, and a member can correct it', async ({ page }) => {
  await signIn(page);

  await page.getByRole('button', { name: /Yeni Belge Yükle/ }).first().click();
  await page.locator('input[type="file"]').setInputFiles(UPLOAD_FILE);
  await page.getByTestId('evidence-upload-category').selectOption('CAT-03');
  await page.getByRole('button', { name: /Cloudflare R2/ }).click();
  await expect(page.getByText(UPLOAD_TITLE).first()).toBeVisible({ timeout: 30_000 });

  const row = await prisma.evidence.findFirst({
    where: { tenantId: TENANT_ID, fileName: UPLOAD_FILE.name },
    select: { id: true, orgType: true, orgTypeSource: true },
  });
  expect(row).toMatchObject({ orgType: 'UNIVERSITY', orgTypeSource: 'CORDIS' });

  await openDrawer(page, UPLOAD_TITLE);
  const select = page.getByTestId('evidence-org-type-select');
  const source = page.getByTestId('evidence-org-type-source');
  await expect(select).toHaveValue('UNIVERSITY');
  await expect(source).toHaveAttribute('data-source', 'CORDIS');
  await expect(source).toHaveText("CORDIS'ten");
  await page.screenshot({ path: `${SHOTS}/03-cordis-derived.png`, fullPage: true });

  await select.selectOption('RESEARCH');
  await expect(source).toHaveAttribute('data-source', 'USER');
  await expect
    .poll(async () =>
      prisma.evidence.findFirst({ where: { id: row?.id ?? '-', tenantId: TENANT_ID }, select: { orgType: true, orgTypeSource: true } }),
    )
    .toEqual({ orgType: 'RESEARCH', orgTypeSource: 'USER' });
  await closeDrawer(page);
  await page.screenshot({ path: `${SHOTS}/04-corrected.png`, fullPage: true });
});
