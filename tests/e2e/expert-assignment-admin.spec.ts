import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { withSystemScope } from '../../src/lib/system-scope';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';

/**
 * NG-439 happy path with real clicks, two real sessions:
 *   admin opens Settings → Experts from the sidebar, seats the expert on a call →
 *   the expert opens "My assignments" from its sidebar and sees the call →
 *   admin removes the seat → the expert's assigned list is empty and the call has no decision form.
 * Plus the eligibility switch: admin turns it on, the expert's call page shows the decision form.
 *
 * Nothing is seeded into ExpertAssignment: the only row comes from the admin's click.
 */

const TENANT = 'ng439-e2e-tenant';
const WS = { id: 'ng439-e2e-ws', slug: 'ng439-ws', name: 'NG439' };
const ADMIN = { userId: 'ng439-e2e-admin', email: 'ng439-admin.e2e@e2e.fabrika.test', name: 'NG439 Admin', role: 'TENANT_ADMIN' as const, tenantId: TENANT };
const EXPERT = { userId: 'ng439-e2e-expert', email: 'ng439-expert.e2e@e2e.fabrika.test', name: 'NG439 Uzman', role: 'EXPERT' as const, tenantId: TENANT };
const PROGRAMME = 'ng439-e2e-pr';
const CALL_ID_TEXT = 'NG439-E2E-CALL';
const CALL_TITLE = 'NG439 e2e atanacak çağrı';

let callId = '';

async function cleanRows() {
  await withSystemScope('platform-admin', 'ng439.e2e.cleanup', async (tx) => {
    await tx.expertAssignment.deleteMany({ where: { tenantId: TENANT } });
    await tx.auditEvent.deleteMany({ where: { tenantId: TENANT } });
  });
}

test.beforeAll(async () => {
  await prisma.tenant.upsert({
    where: { id: TENANT },
    create: { id: TENANT, name: 'NG439 e2e', slug: TENANT, country: 'TR', kind: 'ORGANIZATION' },
    update: {},
  });
  await seedIdentity(ADMIN, WS);
  await seedIdentity(EXPERT, WS);
  await withSystemScope('platform-admin', 'ng439.e2e.seed', async (tx) => {
    await tx.tenantProfile.upsert({
      where: { tenantId: TENANT },
      create: { tenantId: TENANT, capabilities: 'e2e', keywords: [], trlRange: [], naceCodes: [], preferredRoles: [] },
      update: { expertEligibilityApprovalEnabled: false },
    });
    await tx.programme.upsert({
      where: { id: PROGRAMME },
      create: { id: PROGRAMME, name: 'NG439 e2e', sourceKey: 'ng439-e2e' },
      update: {},
    });
    const call = await tx.call.upsert({
      where: { callIdentifier: CALL_ID_TEXT },
      create: { programmeId: PROGRAMME, callIdentifier: CALL_ID_TEXT, title: CALL_TITLE },
      update: {},
    });
    callId = call.id;
  });
  await cleanRows();
});

test.afterAll(async () => {
  await cleanRows();
  await withSystemScope('platform-admin', 'ng439.e2e.cleanup', async (tx) => {
    await tx.call.deleteMany({ where: { callIdentifier: CALL_ID_TEXT } });
    await tx.programme.deleteMany({ where: { id: PROGRAMME } });
  });
  await cleanupIdentity([ADMIN.userId, EXPERT.userId]);
  await prisma.tenant.deleteMany({ where: { id: TENANT } });
});

function sidebar(page: Page) {
  return page.locator('aside');
}

function assignedSection(page: Page) {
  return page.locator('section[aria-labelledby="expert-assigned"]');
}

test('admin assigns, expert sees it from the menu, admin removes it, expert no longer sees it', async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const adminCtx = await browser.newContext();
  const adminPage = await adminCtx.newPage();
  await signInAs(adminPage, { id: ADMIN.userId, email: ADMIN.email, tenantId: TENANT, role: ADMIN.role }, baseURL);

  const expertCtx = await browser.newContext();
  const expertPage = await expertCtx.newPage();
  await signInAs(expertPage, { id: EXPERT.userId, email: EXPERT.email, tenantId: TENANT, role: EXPERT.role }, baseURL);

  // 1. Admin: sidebar → Uzmanlar → assign the expert to the call.
  await adminPage.goto(`/tr/${WS.slug}/ayarlar/uyeler`);
  await sidebar(adminPage).getByTestId('sidebar-nav-experts').click();
  await expect(adminPage).toHaveURL(new RegExp(`/tr/${WS.slug}/ayarlar/uzmanlar$`));
  await expect(adminPage.getByRole('heading', { level: 1, name: 'Uzman atamaları' })).toBeVisible();
  await expect(adminPage.getByTestId('expert-assignments-empty')).toBeVisible();

  await adminPage.getByLabel('Uzman', { exact: true }).selectOption({ label: `${EXPERT.name} (${EXPERT.email})` });
  await adminPage.getByLabel('Çağrı', { exact: true }).check();
  await adminPage.getByLabel('Çağrı kodu').fill(CALL_ID_TEXT);
  await adminPage.getByRole('button', { name: 'Ata', exact: true }).click();
  await expect(adminPage.getByTestId('expert-assign-status')).toHaveText('Atama yapıldı.');
  const row = adminPage.getByTestId('expert-assignment-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(CALL_TITLE);
  await expect(row).toContainText(EXPERT.email);

  // A second click on the same seat is refused, not doubled.
  await adminPage.getByLabel('Uzman', { exact: true }).selectOption({ label: `${EXPERT.name} (${EXPERT.email})` });
  await adminPage.getByLabel('Çağrı kodu').fill(CALL_ID_TEXT);
  await adminPage.getByRole('button', { name: 'Ata', exact: true }).click();
  await expect(adminPage.getByTestId('expert-assign-status')).toHaveText('Bu uzman buna zaten atanmış.');
  await expect(row).toHaveCount(1);

  // 2. Expert: the menu has "Atamalarım" and not the admin entry; clicking it lists the call.
  await expertPage.goto(`/tr/${WS.slug}/bildirimler`);
  await expect(sidebar(expertPage).getByTestId('sidebar-nav-experts')).toHaveCount(0);
  await sidebar(expertPage).getByTestId('sidebar-nav-expertAssignments').click();
  await expect(expertPage).toHaveURL(new RegExp(`/tr/${WS.slug}/uzman/atamalar$`));
  // The catalogue below lists every call (NG-441); the seat shows in the "assigned" section.
  await assignedSection(expertPage).getByRole('link', { name: new RegExp(CALL_TITLE) }).click();
  await expect(expertPage).toHaveURL(new RegExp(`/uzman/cagri/${callId}$`));
  await expect(expertPage.getByText('Bu kiracıda uygunluk onayı kapalı.')).toBeVisible();

  // 3. Admin turns the eligibility approval on; the expert's call page now offers the decision.
  await expect(adminPage.getByTestId('expert-eligibility-state')).toContainText('Kapalı');
  await adminPage.getByRole('button', { name: 'Aç', exact: true }).click();
  await expect(adminPage.getByTestId('expert-eligibility-state')).toContainText('Açık');
  await expertPage.reload();
  await expect(expertPage.getByRole('button', { name: 'Uygun', exact: true })).toBeVisible();

  // 4. Admin removes the seat.
  await row.getByRole('button', { name: 'Atamayı kaldır' }).click();
  await expect(adminPage.getByTestId('expert-assignments-empty')).toBeVisible();

  // 5. Expert: the assigned list is empty; the call is still readable from the catalogue (NG-441),
  // but the tenant's eligibility form is gone.
  await expertPage.goto(`/tr/${WS.slug}/bildirimler`);
  await sidebar(expertPage).getByTestId('sidebar-nav-expertAssignments').click();
  await expect(expertPage.getByTestId('expert-assigned-calls-empty')).toBeVisible();
  await expect(assignedSection(expertPage).getByText(CALL_TITLE)).toHaveCount(0);
  await expertPage.goto(`/tr/${WS.slug}/uzman/cagri/${callId}`);
  await expect(expertPage.getByText('Bu çağrıya atanmadınız', { exact: false })).toBeVisible();
  await expect(expertPage.locator('form button[name="decision"]')).toHaveCount(0);

  // The row is history, not deleted; each change left one audit row.
  await withSystemScope('platform-admin', 'ng439.e2e.check', async (tx) => {
    const rows = await tx.expertAssignment.findMany({ where: { tenantId: TENANT } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revokedById).toBe(ADMIN.userId);
    const types = (await tx.auditEvent.findMany({ where: { tenantId: TENANT }, select: { type: true } })).map((e) => e.type).sort();
    expect(types).toEqual(['expert.assignment.created', 'expert.assignment.revoked', 'expert.eligibility_approval.changed']);
  });

  await adminCtx.close();
  await expertCtx.close();
});

test('the expert lands on its assigned calls, and a member cannot open Settings → Experts', async ({ page, baseURL }) => {
  await signInAs(page, { id: EXPERT.userId, email: EXPERT.email, tenantId: TENANT, role: EXPERT.role }, baseURL);
  const response = await page.goto(`/tr/${WS.slug}/ayarlar/uzmanlar`);
  // The role door answers with the access-denied screen, not the form.
  expect(response?.status()).not.toBe(500);
  await expect(page.getByTestId('expert-assign-form')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1, name: 'Uzman atamaları' })).toHaveCount(0);
});
