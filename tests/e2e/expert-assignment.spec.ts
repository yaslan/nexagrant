import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { withSystemScope } from '../../src/lib/system-scope';
import { EXPERT_CATALOG_PAGE_SIZE } from '../../src/lib/expert-assignment/server/catalog';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';

/**
 * NG-61 (Uzman) happy path, in a real browser on a real session: an EXPERT sees the one call
 * assigned to it under "assigned to me". NG-441 (K-590184): the call catalogue is open to every
 * expert, so an unassigned call is listed in the catalogue and its page answers 200, without the
 * eligibility form (the tenant data stays behind the assignment). A call that does not exist is 404.
 *
 * Not covered here: the tenant admin's invitation and its acceptance. The EXPERT identity is seeded
 * directly (the same way every role spec does), so the invitation path is not exercised by this file.
 */

const TENANT = 'ng61-expert-e2e-tenant';
const WS = { id: 'ng61-expert-e2e-ws', slug: 'ng61-uzman-ws', name: 'NG61 Uzman' };
const EXPERT = {
  userId: 'ng61-expert-e2e-user',
  email: 'ng61-expert.e2e@e2e.fabrika.test',
  role: 'EXPERT' as const,
  tenantId: TENANT,
};
const PROGRAMME = 'ng61-e2e-pr';
const ASSIGNED_TITLE = 'NG61 atanmış çağrı';
const OTHER_TITLE = 'NG61 atanmamış çağrı';

let assignedCallId = '';
let otherCallId = '';

test.beforeAll(async () => {
  await prisma.tenant.upsert({
    where: { id: TENANT },
    create: { id: TENANT, name: 'NG61 Uzman e2e', slug: TENANT, country: 'TR', kind: 'ORGANIZATION' },
    update: {},
  });
  await seedIdentity(EXPERT, WS);

  await withSystemScope('platform-admin', 'ng61.e2e.seed', async (tx) => {
    await tx.programme.upsert({
      where: { id: PROGRAMME },
      create: { id: PROGRAMME, name: 'NG61 e2e', sourceKey: 'ng61-e2e' },
      update: {},
    });
    const assigned = await tx.call.upsert({
      where: { callIdentifier: 'NG61-E2E-A' },
      create: { programmeId: PROGRAMME, callIdentifier: 'NG61-E2E-A', title: ASSIGNED_TITLE },
      update: {},
    });
    const other = await tx.call.upsert({
      where: { callIdentifier: 'NG61-E2E-B' },
      create: { programmeId: PROGRAMME, callIdentifier: 'NG61-E2E-B', title: OTHER_TITLE },
      update: {},
    });
    assignedCallId = assigned.id;
    otherCallId = other.id;
    const existing = await tx.expertAssignment.findFirst({
      where: { tenantId: TENANT, userId: EXPERT.userId, callId: assignedCallId, revokedAt: null },
    });
    if (!existing) {
      await tx.expertAssignment.create({
        data: { tenantId: TENANT, userId: EXPERT.userId, callId: assignedCallId },
      });
    }
  });
});

test.afterAll(async () => {
  await withSystemScope('platform-admin', 'ng61.e2e.cleanup', async (tx) => {
    await tx.expertAssignment.deleteMany({ where: { tenantId: TENANT } });
    await tx.call.deleteMany({ where: { callIdentifier: { startsWith: 'NG61-E2E-' } } });
    await tx.programme.deleteMany({ where: { id: PROGRAMME } });
  });
  await cleanupIdentity([EXPERT.userId]);
  await prisma.tenant.deleteMany({ where: { id: TENANT } });
});

test('assigned to me lists only the assigned call; the catalogue lists the unassigned one too', async ({ page }) => {
  await signInAs(page, { id: EXPERT.userId, email: EXPERT.email, tenantId: TENANT, role: EXPERT.role });
  // The catalogue is paged by identifier; open the page that holds NG61-E2E-B (the e2e DB has other calls).
  const before = await prisma.call.count({ where: { callIdentifier: { lt: 'NG61-E2E-B' } } });
  const sayfa = Math.floor(before / EXPERT_CATALOG_PAGE_SIZE) + 1;
  const response = await page.goto(`/tr/${WS.slug}/uzman/atamalar?sayfa=${sayfa}`);
  expect(response?.status()).toBe(200);
  const assigned = page.locator('section[aria-labelledby="expert-assigned"]');
  const catalog = page.locator('section[aria-labelledby="expert-catalog"]');
  await expect(assigned.getByText(ASSIGNED_TITLE)).toBeVisible();
  await expect(assigned.getByText(OTHER_TITLE)).toHaveCount(0);
  await expect(catalog.getByText(OTHER_TITLE)).toBeVisible();
});

test('an unassigned call opens (200) with the call, and without the eligibility form', async ({ page }) => {
  await signInAs(page, { id: EXPERT.userId, email: EXPERT.email, tenantId: TENANT, role: EXPERT.role });
  const response = await page.goto(`/tr/${WS.slug}/uzman/cagri/${otherCallId}`);
  expect(response?.status()).toBe(200);
  await expect(page.getByText(OTHER_TITLE)).toBeVisible();
  await expect(page.getByText('Bu çağrıya atanmadınız', { exact: false })).toBeVisible();
  await expect(page.locator('form button[name="decision"]')).toHaveCount(0);
});

test('a call that does not exist answers 404', async ({ page }) => {
  await signInAs(page, { id: EXPERT.userId, email: EXPERT.email, tenantId: TENANT, role: EXPERT.role });
  const response = await page.goto(`/tr/${WS.slug}/uzman/cagri/ng441-no-such-call`);
  expect(response?.status()).toBe(404);
});

test('the assigned call opens and shows the internal pre-assessment note', async ({ page }) => {
  await signInAs(page, { id: EXPERT.userId, email: EXPERT.email, tenantId: TENANT, role: EXPERT.role });
  await page.goto(`/tr/${WS.slug}/uzman/cagri/${assignedCallId}`);
  await expect(page.getByText(ASSIGNED_TITLE)).toBeVisible();
  await expect(page.getByText('İç ön değerlendirme', { exact: false })).toBeVisible();
});
