import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { withSystemScope } from '../../src/lib/system-scope';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';

/**
 * NG-61 (Uzman) happy path, in a real browser on a real session: an EXPERT sees the one call
 * assigned to it and nothing else. The unassigned call answers 404, the same as a missing one.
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

test('an expert sees the call assigned to it, and only that one', async ({ page }) => {
  await signInAs(page, { id: EXPERT.userId, email: EXPERT.email, tenantId: TENANT, role: EXPERT.role });
  await page.goto(`/tr/${WS.slug}/uzman/atamalar`);
  await expect(page.getByText(ASSIGNED_TITLE)).toBeVisible();
  await expect(page.getByText(OTHER_TITLE)).toHaveCount(0);
});

test('an unassigned call answers 404, as a missing call does', async ({ page }) => {
  await signInAs(page, { id: EXPERT.userId, email: EXPERT.email, tenantId: TENANT, role: EXPERT.role });
  const response = await page.goto(`/tr/${WS.slug}/uzman/cagri/${otherCallId}`);
  expect(response?.status()).toBe(404);
  await expect(page.getByText(OTHER_TITLE)).toHaveCount(0);
});

test('the assigned call opens and shows the internal pre-assessment note', async ({ page }) => {
  await signInAs(page, { id: EXPERT.userId, email: EXPERT.email, tenantId: TENANT, role: EXPERT.role });
  await page.goto(`/tr/${WS.slug}/uzman/cagri/${assignedCallId}`);
  await expect(page.getByText(ASSIGNED_TITLE)).toBeVisible();
  await expect(page.getByText('İç ön değerlendirme', { exact: false })).toBeVisible();
});
