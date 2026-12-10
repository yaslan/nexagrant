import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';

/**
 * NG-527 — the pipeline card's "İlgili modüller" block. Each of its five links is clicked in a
 * real browser against a real database; none may land on the not-found page.
 *
 * Before the fix, concept-note, evaluations, documents and application pointed at
 * `pipeline/<id>/<page>`, which does not exist. The expected paths below are written out
 * literally, so the test states the contract instead of reading it back from the helper.
 */

const TENANT_ID = 'ng527-e2e-tenant';
const WS_SLUG = 'ng527-e2e-ws';
const WS_ID = 'ng527-e2e-workspace';
const USER_ID = 'e2e-ng527-owner';
const USER_EMAIL = 'ng527-e2e@fabrika.test';
const OPP_ID = 'ng527-e2e-opportunity';
const OPP_TITLE = 'NG-527 — İlgili modül bağlantıları';

/** Modules the five pages are gated on (M2, M6, M8, M10, M11) plus M5 for the board itself. */
const MODULES = ['M2', 'M5', 'M6', 'M8', 'M10', 'M11'] as const;

const SHOTS = shotsDir('NG-527-screenshots');

/** Link → the path it must open, one per locale. `opp` is the opportunity id. */
function expectedTargets(locale: 'tr' | 'en') {
  const base = `/${locale}/${WS_SLUG}`;
  return [
    { label: 'concept-note', href: `${base}/opportunities/${OPP_ID}/m2`, path: `opportunities/${OPP_ID}/m2` },
    { label: 'consortium', href: `${base}/pipeline/${OPP_ID}/consortium`, path: `pipeline/${OPP_ID}/consortium` },
    { label: 'evaluations', href: `${base}/opportunities/${OPP_ID}/evaluations`, path: `opportunities/${OPP_ID}/evaluations` },
    { label: 'documents', href: `${base}/opportunities/${OPP_ID}/documents`, path: `opportunities/${OPP_ID}/documents` },
    { label: 'application', href: `${base}/opportunities/${OPP_ID}/application`, path: `opportunities/${OPP_ID}/application` },
  ] as const;
}

async function openCardModal(page: Page, locale: 'tr' | 'en') {
  await page.goto(`/${locale}/${WS_SLUG}/pipeline`);
  const card = page.getByTestId(`pipeline-card-${OPP_ID}`);
  await expectHydrated(card);
  await card.click();
  const modal = page.getByTestId(`pipeline-modal-${OPP_ID}`);
  await expect(modal).toBeVisible();
  return modal;
}

test.describe('pipeline card — İlgili modüller links', () => {
  test.beforeAll(async () => {
    await prisma.tenant.upsert({
      where: { id: TENANT_ID },
      update: {},
      create: { id: TENANT_ID, name: 'NG-527 E2E', slug: 'ng527-e2e', country: 'TR', orgType: 'SME' },
    });
    await seedIdentity(
      { userId: USER_ID, email: USER_EMAIL, name: 'NG-527 Owner', role: 'TENANT_OWNER', tenantId: TENANT_ID },
      { id: WS_ID, slug: WS_SLUG, name: 'NG-527 E2E' },
    );
    for (const moduleId of MODULES) {
      await prisma.moduleState.upsert({
        where: { tenantId_moduleId: { tenantId: TENANT_ID, moduleId } },
        update: { status: 'ON' },
        create: { tenantId: TENANT_ID, moduleId, status: 'ON', changedBy: 'e2e-ng527' },
      });
    }
    await prisma.opportunity.upsert({
      where: { id: OPP_ID },
      update: { title: OPP_TITLE, deletedAt: null, deletionReason: null },
      create: {
        id: OPP_ID,
        tenantId: TENANT_ID,
        workspaceId: WS_ID,
        title: OPP_TITLE,
        stage: 'G0',
        status: 'ACTIVE',
        intendedRole: 'coordinator',
        ownerId: USER_ID,
      },
    });
  });

  test.afterAll(async () => {
    await prisma.opportunity.deleteMany({ where: { id: OPP_ID } });
    await prisma.moduleState.deleteMany({ where: { tenantId: TENANT_ID } });
    await cleanupIdentity([USER_ID]);
    await prisma.$disconnect();
  });

  for (const locale of ['tr', 'en'] as const) {
    test(`all five module links open a real page (${locale})`, async ({ page }) => {
      await signInAs(page, {
        id: USER_ID,
        email: USER_EMAIL,
        name: 'NG-527 Owner',
        role: 'TENANT_OWNER',
        tenantId: TENANT_ID,
      });

      for (const target of expectedTargets(locale)) {
        const modal = await openCardModal(page, locale);
        const link = modal.locator(`a[href="${target.href}"]`);
        await expect(link, `${target.label} link in the modal`).toHaveCount(1);
        await link.click();

        await expect(page, `${target.label} navigates`).toHaveURL(new RegExp(`${target.href.replace(/[/.]/g, '\\$&')}$`));
        // The not-found page of the app: a 404 here means the link is still broken.
        await expect(page.getByText('Sayfa Bulunamadı')).toHaveCount(0);
        await expect(page.getByText('Page not found', { exact: false })).toHaveCount(0);
        await page.screenshot({ path: `${SHOTS}/${locale}-${target.label}.png`, fullPage: true });
      }
    });
  }
});
