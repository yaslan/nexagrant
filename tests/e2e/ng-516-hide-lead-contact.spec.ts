import path from 'node:path';
import { test, expect } from '@playwright/test';

import trMessages from '../../messages/tr.json';
import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';

/**
 * NG-516 Faz 2 — "Kişiyi kaldır" on the lead detail page, real clicks.
 * Happy path: a TENANT_OWNER hides a contact through the confirm dialog; the contact leaves the
 * page and the row gets `deletedAt` + `admin_hidden`. Negative: a PIPELINE_MANAGER (can write, not
 * admin) never sees the button.
 * Own tenant; M18 is switched on with a PILOT ModuleState row (same pattern as NG-135).
 */
const TENANT = 'ng516-e2e-tenant';
const WORKSPACE_ID = 'ng516-e2e-workspace';
const WS = 'ng516-e2e';
const OWNER_ID = 'ng516-e2e-owner';
const OWNER_EMAIL = 'ng516-e2e-owner@e2e.fabrika.test';
const MEMBER_ID = 'ng516-e2e-member';
const MEMBER_EMAIL = 'ng516-e2e-member@e2e.fabrika.test';
const ADMIN_ID = 'ng516-e2e-admin';
const ADMIN_EMAIL = 'ng516-e2e-admin@e2e.fabrika.test';
const SHOTS = shotsDir('NG-516');
const RUN = Date.now().toString(36);
const ORG_NAME = `NG516 E2E Kurum ${RUN}`;
const HIDE_NAME = `NG516 Kaldırılacak ${RUN}`;
const KEEP_NAME = `NG516 Kalacak ${RUN}`;
const ADMIN_HIDE_NAME = `NG516 Admin Kaldıracak ${RUN}`;
const m = trMessages.m18.lead;

let orgId = '';
let hideId = '';
let adminHideId = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  await prisma.tenant.upsert({
    where: { id: TENANT },
    create: { id: TENANT, name: 'NG-516 e2e (internal)', slug: TENANT, country: 'TR', orgType: 'SME' },
    update: {},
  });
  await prisma.workspace.upsert({
    where: { id: WORKSPACE_ID },
    create: { id: WORKSPACE_ID, tenantId: TENANT, name: 'NG-516 e2e', slug: WS },
    update: { slug: WS },
  });
  for (const [id, email, name, role] of [
    [OWNER_ID, OWNER_EMAIL, 'NG516 Owner', 'TENANT_OWNER'],
    [MEMBER_ID, MEMBER_EMAIL, 'NG516 Pipeline Manager', 'PIPELINE_MANAGER'],
    [ADMIN_ID, ADMIN_EMAIL, 'NG516 Admin', 'TENANT_ADMIN'],
  ] as const) {
    await prisma.user.upsert({
      where: { id },
      create: { id, email, name, locale: 'tr' },
      update: { email },
    });
    await prisma.membership.upsert({
      where: { tenantId_userId: { tenantId: TENANT, userId: id } },
      create: { tenantId: TENANT, userId: id, role, workspaceIds: [WORKSPACE_ID] },
      update: { role, workspaceIds: [WORKSPACE_ID] },
    });
  }
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: TENANT, moduleId: 'M18' } },
    create: { tenantId: TENANT, moduleId: 'M18', status: 'PILOT', changedBy: 'ng-516 e2e' },
    update: { status: 'PILOT' },
  });
  // Fresh organisation per run. Contacts are seeded directly; the hide itself is a real click.
  await prisma.leadContact.deleteMany({ where: { tenantId: TENANT } });
  await prisma.leadOrganization.deleteMany({ where: { tenantId: TENANT } });
  const org = await prisma.leadOrganization.create({ data: { tenantId: TENANT, name: ORG_NAME } });
  orgId = org.id;
  const hide = await prisma.leadContact.create({ data: { tenantId: TENANT, organizationId: orgId, fullName: HIDE_NAME } });
  hideId = hide.id;
  await prisma.leadContact.create({ data: { tenantId: TENANT, organizationId: orgId, fullName: KEEP_NAME } });
  const adminHide = await prisma.leadContact.create({
    data: { tenantId: TENANT, organizationId: orgId, fullName: ADMIN_HIDE_NAME },
  });
  adminHideId = adminHide.id;
});

test.afterAll(async () => {
  await prisma.$disconnect();
});

test('tenant owner hides a contact through the confirm dialog', async ({ page }) => {
  await signInAs(page, { id: OWNER_ID, email: OWNER_EMAIL, tenantId: TENANT, role: 'TENANT_OWNER' });
  await page.goto(`/tr/${WS}/musteri-hatti/leads/${orgId}`);

  const hideRow = page.getByRole('listitem').filter({ hasText: HIDE_NAME });
  await expect(hideRow).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, 'ng516-01-before-hide.png'), fullPage: true, caret: 'initial' });

  await hideRow.getByRole('button', { name: m.hideContact }).click();
  const dialog = page.getByRole('dialog', { name: m.hideContactTitle });
  await expect(dialog).toBeVisible();
  // The window comes from env (default 180); the test only checks the sentence shape.
  await expect(dialog).toContainText(/\d+ gün sonra/);
  await expect(dialog).toContainText('geri alınamaz');
  await page.screenshot({ path: path.join(SHOTS, 'ng516-02-dialog.png'), fullPage: true, caret: 'initial' });

  await dialog.getByRole('button', { name: m.hideContactConfirm }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(HIDE_NAME)).toHaveCount(0);
  await expect(page.getByText(KEEP_NAME)).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, 'ng516-03-after-hide.png'), fullPage: true, caret: 'initial' });

  const row = await prisma.leadContact.findUniqueOrThrow({ where: { id: hideId } });
  expect(row.deletedAt).not.toBeNull();
  expect(row.deletionReason).toBe('admin_hidden');
});

test('tenant admin sees the hide button and can hide a contact', async ({ page }) => {
  // TENANT_ADMIN holds client_pipeline_admin too (rbac.ts): the positive path must work for them as well.
  await signInAs(page, { id: ADMIN_ID, email: ADMIN_EMAIL, tenantId: TENANT, role: 'TENANT_ADMIN' });
  await page.goto(`/tr/${WS}/musteri-hatti/leads/${orgId}`);

  const row = page.getByRole('listitem').filter({ hasText: ADMIN_HIDE_NAME });
  await expect(row).toBeVisible();
  await expect(row.getByRole('button', { name: m.hideContact })).toBeVisible();

  await row.getByRole('button', { name: m.hideContact }).click();
  const dialog = page.getByRole('dialog', { name: m.hideContactTitle });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: m.hideContactConfirm }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(ADMIN_HIDE_NAME)).toHaveCount(0);

  const hidden = await prisma.leadContact.findUniqueOrThrow({ where: { id: adminHideId } });
  expect(hidden.deletedAt).not.toBeNull();
  expect(hidden.deletionReason).toBe('admin_hidden');
});

test('pipeline manager (writes, not admin) does not see the hide button', async ({ page }) => {
  // PIPELINE_MANAGER passes the PILOT gate and can edit the pipeline, but holds no
  // client_pipeline_admin, so the hide action is the one thing that must stay hidden from them.
  await signInAs(page, { id: MEMBER_ID, email: MEMBER_EMAIL, tenantId: TENANT, role: 'PIPELINE_MANAGER' });
  await page.goto(`/tr/${WS}/musteri-hatti/leads/${orgId}`);

  await expect(page.getByRole('heading', { name: ORG_NAME })).toBeVisible();
  await expect(page.getByText(KEEP_NAME)).toBeVisible();
  await expect(page.getByRole('button', { name: m.hideContact })).toHaveCount(0);
});
