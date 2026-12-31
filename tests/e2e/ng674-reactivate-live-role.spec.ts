import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * NG-674 (NG-666 Ö-B), on a real browser and database, two roles, TR and EN.
 *
 * A call has a live opportunity (L, owned by the owner). Its withdrawn sibling (W) is owned by the
 * expert. Reactivating W while L is live is refused (CALL_ALREADY_HAS_LIVE):
 *   - TENANT_OWNER (has view_proposal): the refusal names L and offers "Yine de etkinleştir"; the
 *     confirmed second reactivation opens a second live card (unchanged behaviour);
 *   - EXPERT (no view_proposal, owns W): the detail page is gated by view_proposal, so the reactivate
 *     form is not offered at all and the live count does not change.
 * The server rule that refuses the override for a role without view_proposal is covered by
 * tests/ng674-live-duplicate-role.live.test.ts. Screenshots go to NG674_SHOTS
 * (default: test-artifacts/NG-674).
 */

const SHOTS = path.resolve(process.env.NG674_SHOTS ?? 'test-artifacts/NG-674');
mkdirSync(SHOTS, { recursive: true });

const F = {
  tenantId: 'ng674-e2e-tenant',
  workspaceId: 'ng674-e2e-workspace',
  workspaceSlug: 'ng674-e2e-ws',
  ownerId: 'ng674-e2e-owner',
  ownerEmail: 'ng674-e2e-owner@fabrika.test',
  expertId: 'ng674-e2e-expert',
  expertEmail: 'ng674-e2e-expert@fabrika.test',
  topic: 'NG674-E2E-CALL',
  withdrawn: 'ng674-e2e-withdrawn',
  live: 'ng674-e2e-live',
} as const;

const WITHDRAW_REASON = 'Ortak bulunamadı';
const REACTIVATE_REASON = 'Ortak bulundu, yeniden başvuracağız';

const COPY = {
  tr: {
    locale: 'tr',
    refusal: 'Bu çağrı için etkin bir fırsat var.',
    force: 'Yine de etkinleştir',
    kindReactivated: 'Yeniden etkinleştirildi',
  },
  en: {
    locale: 'en',
    refusal: 'This call already has a live opportunity.',
    force: 'Reactivate anyway',
    kindReactivated: 'Reactivated',
  },
} as const;

async function seedFixture() {
  await prisma.tenant.upsert({
    where: { id: F.tenantId },
    update: {},
    create: { id: F.tenantId, name: 'NG674 E2E', slug: 'ng674-e2e', country: 'TR', orgType: 'SME' },
  });
  await prisma.workspace.upsert({
    where: { id: F.workspaceId },
    update: {},
    create: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG674 E2E', slug: F.workspaceSlug },
  });
  await prisma.user.upsert({
    where: { id: F.ownerId },
    update: { email: F.ownerEmail, name: 'NG674 E2E Owner' },
    create: { id: F.ownerId, email: F.ownerEmail, name: 'NG674 E2E Owner', locale: 'tr' },
  });
  await prisma.user.upsert({
    where: { id: F.expertId },
    update: { email: F.expertEmail, name: 'NG674 E2E Expert' },
    create: { id: F.expertId, email: F.expertEmail, name: 'NG674 E2E Expert', locale: 'tr' },
  });
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: F.tenantId, moduleId: 'M5' } },
    update: { status: 'ON' },
    create: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'seed-ng674-e2e' },
  });
  await prisma.membership.upsert({
    where: { tenantId_userId: { tenantId: F.tenantId, userId: F.ownerId } },
    update: { role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
    create: { userId: F.ownerId, tenantId: F.tenantId, role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
  });
  await prisma.membership.upsert({
    where: { tenantId_userId: { tenantId: F.tenantId, userId: F.expertId } },
    update: { role: 'EXPERT', workspaceIds: [F.workspaceId] },
    create: { userId: F.expertId, tenantId: F.tenantId, role: 'EXPERT', workspaceIds: [F.workspaceId] },
  });
  const opps = [
    { id: F.withdrawn, title: 'NG674 E2E — WITHDRAWN', status: 'WITHDRAWN' as const, ownerId: F.expertId },
    { id: F.live, title: 'NG674 E2E — LIVE', status: 'ACTIVE' as const, ownerId: F.ownerId },
  ];
  for (const o of opps) {
    const data = { title: o.title, status: o.status, topicId: F.topic, deletedAt: null, deletionReason: null };
    await prisma.opportunity.upsert({
      where: { id: o.id },
      update: { ...data, ownerId: o.ownerId },
      create: {
        id: o.id,
        tenantId: F.tenantId,
        workspaceId: F.workspaceId,
        stage: 'G0',
        intendedRole: 'coordinator',
        ownerId: o.ownerId,
        ...data,
      },
    });
  }
  await prisma.decisionLog.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.decisionLog.create({
    data: {
      tenantId: F.tenantId,
      opportunityId: F.withdrawn,
      kind: 'WITHDRAW',
      reason: WITHDRAW_REASON,
      fromStatus: 'ACTIVE',
      toStatus: 'WITHDRAWN',
      decidedById: F.expertId,
    },
  });
}

async function rollbackFixture() {
  await prisma.decisionLog.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.auditEvent.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.user.deleteMany({ where: { id: { in: [F.ownerId, F.expertId] } } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });
}

async function liveCount(): Promise<number> {
  return prisma.opportunity.count({
    where: { tenantId: F.tenantId, topicId: F.topic, deletedAt: null, status: { not: 'WITHDRAWN' } },
  });
}

async function statusOf(id: string): Promise<string> {
  return (await prisma.opportunity.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
}

test.describe('NG-674: "reactivate anyway" needs view_proposal (two roles, TR and EN)', () => {
  test.beforeAll(async () => {
    await seedFixture();
  });

  test.afterAll(async () => {
    if (process.env.NG674_E2E_KEEP !== '1') await rollbackFixture();
    await prisma.$disconnect();
  });

  test.beforeEach(async () => {
    // Each test starts with W withdrawn, L live, and no REACTIVATE row.
    await prisma.opportunity.update({ where: { id: F.withdrawn }, data: { status: 'WITHDRAWN' } });
    await prisma.opportunity.update({ where: { id: F.live }, data: { status: 'ACTIVE' } });
    await prisma.decisionLog.deleteMany({ where: { tenantId: F.tenantId, kind: 'REACTIVATE' } });
  });

  for (const copy of [COPY.tr, COPY.en]) {
    test(`[${copy.locale}] TENANT_OWNER: refusal offers "${copy.force}", and it opens a second live card`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await signInAs(page, { id: F.ownerId, email: F.ownerEmail, name: 'NG674 E2E Owner', role: 'TENANT_OWNER', tenantId: F.tenantId });
      await page.goto(`/${copy.locale}/${F.workspaceSlug}/pipeline/${F.withdrawn}`);
      const app = page.getByRole('main');
      await expectHydrated(app.getByRole('heading').first());

      const before = await liveCount();
      console.log(`[ng674 ${copy.locale} TENANT_OWNER] live cards before: ${before}`);
      expect(before).toBe(1);

      await app.getByTestId('pipeline-reactivate-open').click();
      await app.getByTestId('pipeline-reactivate-reason').fill(REACTIVATE_REASON);
      await app.getByTestId('pipeline-reactivate-submit').click();

      const error = app.getByTestId('pipeline-reactivate-error');
      await expect(error).toBeVisible({ timeout: 20_000 });
      await expect(error).toContainText(copy.refusal);
      await expect(app.getByTestId('pipeline-reactivate-force')).toHaveText(copy.force);
      await error.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await page.screenshot({ path: path.join(SHOTS, `${copy.locale}-owner-01-refused.png`) });
      expect(await statusOf(F.withdrawn)).toBe('WITHDRAWN');

      await app.getByTestId('pipeline-reactivate-force').click();
      await expect(app.getByTestId('pipeline-withdrawn-warning')).toHaveCount(0, { timeout: 20_000 });
      await expect(app.getByTestId('pipeline-decision-log')).toContainText(copy.kindReactivated);
      expect(await statusOf(F.withdrawn)).toBe('ACTIVE');

      const after = await liveCount();
      console.log(`[ng674 ${copy.locale} TENANT_OWNER] live cards after: ${after}`);
      expect(after).toBe(2);
      await page.screenshot({ path: path.join(SHOTS, `${copy.locale}-owner-02-reactivated.png`) });
    });

    test(`[${copy.locale}] EXPERT (no view_proposal, owns the withdrawn card): no reactivate form, no second card`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await signInAs(page, { id: F.expertId, email: F.expertEmail, name: 'NG674 E2E Expert', role: 'EXPERT', tenantId: F.tenantId });
      await page.goto(`/${copy.locale}/${F.workspaceSlug}/pipeline/${F.withdrawn}`);
      // The 403 screen (no pipeline page) is the answer for a role without view_proposal.
      await expect(page.getByRole('heading').first()).toBeVisible({ timeout: 20_000 });
      const main = page;

      const before = await liveCount();
      console.log(`[ng674 ${copy.locale} EXPERT] live cards before: ${before}, final URL: ${page.url()}`);
      expect(before).toBe(1);

      await expect(main.getByTestId('pipeline-reactivate-open')).toHaveCount(0);
      await expect(main.getByTestId('pipeline-reactivate-force')).toHaveCount(0);
      await expect(main.getByTestId('pipeline-reactivate-form')).toHaveCount(0);
      await page.screenshot({ path: path.join(SHOTS, `${copy.locale}-expert-01-no-form.png`) });

      const after = await liveCount();
      console.log(`[ng674 ${copy.locale} EXPERT] live cards after: ${after}`);
      expect(after).toBe(1);
      expect(await statusOf(F.withdrawn)).toBe('WITHDRAWN');
    });
  }
});
