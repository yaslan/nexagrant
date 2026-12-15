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

// Round-1 frames (NG-527-screenshots) show the plan-lock screen and stay as they were; this round's
// frames go to a new folder, since committed evidence is written once.
const SHOTS = shotsDir('NG-527-screenshots-fix1');

/**
 * Link → the path it must open, one per locale, and the heading that page renders when it is
 * entitled (the i18n value of that page's title key, read from messages/<locale>.json).
 * A plan-locked page shows its lock screen instead, so a wrong heading means the link landed
 * on a page the account cannot use, not only on a 404.
 */
function expectedTargets(locale: 'tr' | 'en') {
  const base = `/${locale}/${WS_SLUG}`;
  const heading = {
    conceptNote: locale === 'tr' ? 'Konsept Notu Editörü' : 'Concept Note Editor',
    consortium: locale === 'tr' ? 'Konsorsiyum Oluşturucu' : 'Consortium Builder',
    evaluations: locale === 'tr' ? 'İç Ön Değerlendirme & Hakem Simülasyonu' : 'Internal Pre-Assessment & Reviewer Simulation',
    documents: locale === 'tr' ? 'Takip Belgeleri & Eşik Üstü Ödül Paketi' : 'Follow-up Documents & Threshold Award Pack',
    application: locale === 'tr' ? 'Part A & Part B Başvuru Üretim Paneli' : 'Part A & Part B Application Production Panel',
  };
  return [
    { label: 'concept-note', href: `${base}/opportunities/${OPP_ID}/m2`, heading: heading.conceptNote },
    { label: 'consortium', href: `${base}/pipeline/${OPP_ID}/consortium`, heading: heading.consortium },
    { label: 'evaluations', href: `${base}/opportunities/${OPP_ID}/evaluations`, heading: heading.evaluations },
    { label: 'documents', href: `${base}/opportunities/${OPP_ID}/documents`, heading: heading.documents },
    { label: 'application', href: `${base}/opportunities/${OPP_ID}/application`, heading: heading.application },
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
    // Plan entitlement: a module is usable only when the plan grants it too (ModuleState alone
    // leaves the lock screen up). `ultra` is the only purchasable plan that grants M10 and M11
    // (pro lacks them), so one live subscription covers every module the five pages gate on.
    await prisma.subscription.upsert({
      where: { tenantId: TENANT_ID },
      create: { tenantId: TENANT_ID, planId: 'ultra', status: 'ACTIVE' },
      update: { planId: 'ultra', status: 'ACTIVE', planVersionId: null },
    });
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
    await prisma.subscription.deleteMany({ where: { tenantId: TENANT_ID } });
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
        // Page-specific: the page's own title must render (not a plan-lock or empty shell).
        await expect(page.getByRole('heading', { name: target.heading }).first(), `${target.label} heading`).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/${locale}-${target.label}.png`, fullPage: true });
      }
    });
  }
});
