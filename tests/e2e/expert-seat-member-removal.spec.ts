import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { withSystemScope } from '../../src/lib/system-scope';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';

/**
 * NG-449 happy path with real clicks, two real sessions:
 *   admin seats the expert on a call (Settings → Experts) →
 *   admin removes the expert from the team (Settings → Members, confirm) →
 *   the seat is gone from Settings → Experts →
 *   the expert is made an EXPERT member again (a membership row, see below) →
 *   the expert's "My assignments" does NOT show the old call (the seat never comes back).
 *
 * The re-add is a direct membership insert, not the invitation e-mail flow: mailpit is not part of
 * this spec. The part under test is the seat, which must stay closed after the re-add.
 */

const TENANT = 'ng449-e2e-tenant';
const WS = { id: 'ng449-e2e-ws', slug: 'ng449-ws', name: 'NG449' };
const ADMIN = { userId: 'ng449-e2e-admin', email: 'ng449-admin.e2e@e2e.fabrika.test', name: 'NG449 Admin', role: 'TENANT_ADMIN' as const, tenantId: TENANT };
const EXPERT = { userId: 'ng449-e2e-expert', email: 'ng449-expert.e2e@e2e.fabrika.test', name: 'NG449 Uzman', role: 'EXPERT' as const, tenantId: TENANT };
const PROGRAMME = 'ng449-e2e-pr';
const CALL_ID_TEXT = 'NG449-E2E-CALL';
const CALL_TITLE = 'NG449 e2e çağrı (üye çıkarma)';

async function cleanRows() {
  await withSystemScope('platform-admin', 'ng449.e2e.cleanup', async (tx) => {
    await tx.expertAssignment.deleteMany({ where: { tenantId: TENANT } });
    await tx.auditEvent.deleteMany({ where: { tenantId: TENANT } });
  });
}

test.beforeAll(async () => {
  await prisma.tenant.upsert({
    where: { id: TENANT },
    create: { id: TENANT, name: 'NG449 e2e', slug: TENANT, country: 'TR', kind: 'ORGANIZATION' },
    update: {},
  });
  await seedIdentity(ADMIN, WS);
  await seedIdentity(EXPERT, WS);
  await withSystemScope('platform-admin', 'ng449.e2e.seed', async (tx) => {
    await tx.tenantProfile.upsert({
      where: { tenantId: TENANT },
      create: { tenantId: TENANT, capabilities: 'e2e', keywords: [], trlRange: [], naceCodes: [], preferredRoles: [] },
      update: {},
    });
    await tx.programme.upsert({
      where: { id: PROGRAMME },
      create: { id: PROGRAMME, name: 'NG449 e2e', sourceKey: 'ng449-e2e' },
      update: {},
    });
    await tx.call.upsert({
      where: { callIdentifier: CALL_ID_TEXT },
      create: { programmeId: PROGRAMME, callIdentifier: CALL_ID_TEXT, title: CALL_TITLE },
      update: {},
    });
  });
  await cleanRows();
});

test.afterAll(async () => {
  await cleanRows();
  await withSystemScope('platform-admin', 'ng449.e2e.cleanup', async (tx) => {
    await tx.call.deleteMany({ where: { callIdentifier: CALL_ID_TEXT } });
    await tx.programme.deleteMany({ where: { id: PROGRAMME } });
  });
  await cleanupIdentity([ADMIN.userId, EXPERT.userId]);
  await prisma.tenant.deleteMany({ where: { id: TENANT } });
});

function sidebar(page: Page) {
  return page.locator('aside');
}

test('removing an expert member closes the seat, and a re-added expert does not get it back', async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const adminCtx = await browser.newContext();
  const adminPage = await adminCtx.newPage();
  await signInAs(adminPage, { id: ADMIN.userId, email: ADMIN.email, tenantId: TENANT, role: ADMIN.role }, baseURL);

  const expertCtx = await browser.newContext();
  const expertPage = await expertCtx.newPage();
  await signInAs(expertPage, { id: EXPERT.userId, email: EXPERT.email, tenantId: TENANT, role: EXPERT.role }, baseURL);

  // 1. Admin: Settings → Experts, seat the expert on the call.
  await adminPage.goto(`/tr/${WS.slug}/ayarlar/uyeler`);
  await sidebar(adminPage).getByTestId('sidebar-nav-experts').click();
  await expect(adminPage).toHaveURL(new RegExp(`/tr/${WS.slug}/ayarlar/uzmanlar$`));
  await adminPage.getByLabel('Uzman', { exact: true }).selectOption({ label: `${EXPERT.name} (${EXPERT.email})` });
  await adminPage.getByLabel('Çağrı', { exact: true }).check();
  await adminPage.getByLabel('Çağrı kodu').fill(CALL_ID_TEXT);
  await adminPage.getByRole('button', { name: 'Ata', exact: true }).click();
  await expect(adminPage.getByTestId('expert-assign-status')).toHaveText('Atama yapıldı.');
  await expect(adminPage.getByTestId('expert-assignment-row')).toHaveCount(1);

  // 2. Admin: Settings → Members, remove the expert (real click, then the confirm dialog).
  await adminPage.goto(`/tr/${WS.slug}/ayarlar/uyeler`);
  await adminPage.getByRole('button', { name: `${EXPERT.name} üyesini çıkar` }).click();
  await adminPage.getByRole('button', { name: 'Evet, çıkar', exact: true }).click();
  await expect(adminPage.getByText('Üye ekipten çıkarıldı; koltuğu boşaldı.')).toBeVisible();

  // 3. Admin: the seat is no longer listed as live on Settings → Experts.
  await adminPage.goto(`/tr/${WS.slug}/ayarlar/uzmanlar`);
  await expect(adminPage.getByTestId('expert-assignments-empty')).toBeVisible();
  await expect(adminPage.getByTestId('expert-assignment-row')).toHaveCount(0);

  // 4. The same person is made EXPERT again (membership row; see the header note).
  await withSystemScope('platform-admin', 'ng449.e2e.readd', async (tx) => {
    await tx.membership.create({ data: { tenantId: TENANT, userId: EXPERT.userId, role: 'EXPERT' } });
  });

  // 5. Expert: "My assignments" shows no seat. The old call must not come back.
  await expertPage.goto(`/tr/${WS.slug}/bildirimler`);
  await sidebar(expertPage).getByTestId('sidebar-nav-expertAssignments').click();
  await expect(expertPage).toHaveURL(new RegExp(`/tr/${WS.slug}/uzman/atamalar$`));
  await expect(expertPage.getByTestId('expert-assigned-calls-empty')).toBeVisible();
  await expect(expertPage.locator('section[aria-labelledby="expert-assigned"]').getByRole('link', { name: new RegExp(CALL_TITLE) })).toHaveCount(0);
});
