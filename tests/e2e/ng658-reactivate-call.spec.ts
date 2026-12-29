import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * NG-658 B-1 (PR 703 inceleme), on a real browser and database.
 *
 * A call has a live opportunity (L). Its withdrawn sibling (W) is reactivated from its detail page:
 *   1. the server refuses (CALL_ALREADY_HAS_LIVE); the page says the call already has a live
 *      opportunity, links to it, and offers "Yine de etkinleştir" / "Reactivate anyway";
 *   2. the link opens L;
 *   3. "Yine de etkinleştir" (the confirmed second) reactivates W: two live opportunities, decision
 *      log REACTIVATE row, no duplicate-write on the first refusal.
 * TR and EN; screenshots at 1440 and 360 px. Screenshots go to NG658_SHOTS (default: test-artifacts/NG-658).
 */

const SHOTS = path.resolve(process.env.NG658_SHOTS ?? 'test-artifacts/NG-658');
mkdirSync(SHOTS, { recursive: true });

const F = {
  tenantId: 'ng658-e2e-tenant',
  workspaceId: 'ng658-e2e-workspace',
  workspaceSlug: 'ng658-e2e-ws',
  ownerId: 'ng658-e2e-owner',
  ownerEmail: 'ng658-e2e-owner@fabrika.test',
  topic: 'NG658-E2E-CALL',
  withdrawn: 'ng658-e2e-withdrawn',
  live: 'ng658-e2e-live',
} as const;

const WITHDRAW_REASON = 'Ortak bulunamadı';
const REACTIVATE_REASON = 'Ortak bulundu, yeniden başvuracağız';

const COPY = {
  tr: {
    locale: 'tr',
    refusal: 'Bu çağrı için etkin bir fırsat var.',
    link: 'Mevcut fırsatı aç',
    force: 'Yine de etkinleştir',
    kindReactivated: 'Yeniden etkinleştirildi',
  },
  en: {
    locale: 'en',
    refusal: 'This call already has a live opportunity.',
    link: 'Open the existing opportunity',
    force: 'Reactivate anyway',
    kindReactivated: 'Reactivated',
  },
} as const;

type Copy = (typeof COPY)[keyof typeof COPY];

const VIEWPORTS = [
  { name: '1440', width: 1440, height: 900 },
  { name: '360', width: 360, height: 780 },
] as const;

async function seedFixture() {
  await prisma.tenant.upsert({
    where: { id: F.tenantId },
    update: {},
    create: { id: F.tenantId, name: 'NG658 E2E', slug: 'ng658-e2e', country: 'TR', orgType: 'SME' },
  });
  await prisma.workspace.upsert({
    where: { id: F.workspaceId },
    update: {},
    create: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG658 E2E', slug: F.workspaceSlug },
  });
  await prisma.user.upsert({
    where: { id: F.ownerId },
    update: { email: F.ownerEmail, name: 'NG658 E2E Owner' },
    create: { id: F.ownerId, email: F.ownerEmail, name: 'NG658 E2E Owner', locale: 'tr' },
  });
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: F.tenantId, moduleId: 'M5' } },
    update: { status: 'ON' },
    create: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'seed-ng658-e2e' },
  });
  await prisma.membership.upsert({
    where: { tenantId_userId: { tenantId: F.tenantId, userId: F.ownerId } },
    update: { role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
    create: { userId: F.ownerId, tenantId: F.tenantId, role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
  });
  const opps = [
    { id: F.withdrawn, title: 'NG658 E2E — WITHDRAWN', status: 'WITHDRAWN' as const },
    { id: F.live, title: 'NG658 E2E — LIVE', status: 'ACTIVE' as const },
  ];
  for (const o of opps) {
    const data = { title: o.title, status: o.status, topicId: F.topic, deletedAt: null, deletionReason: null };
    await prisma.opportunity.upsert({
      where: { id: o.id },
      update: data,
      create: {
        id: o.id,
        tenantId: F.tenantId,
        workspaceId: F.workspaceId,
        stage: 'G0',
        intendedRole: 'coordinator',
        ownerId: F.ownerId,
        ...data,
      },
    });
  }
  // The withdrawn one needs its WITHDRAW row, so the reactivation target is ACTIVE.
  await prisma.decisionLog.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.decisionLog.create({
    data: {
      tenantId: F.tenantId,
      opportunityId: F.withdrawn,
      kind: 'WITHDRAW',
      reason: WITHDRAW_REASON,
      fromStatus: 'ACTIVE',
      toStatus: 'WITHDRAWN',
      decidedById: F.ownerId,
    },
  });
}

async function rollbackFixture() {
  await prisma.decisionLog.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.auditEvent.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.user.deleteMany({ where: { id: F.ownerId } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });
}

async function openWithdrawn(page: Page, copy: Copy) {
  await signInAs(page, { id: F.ownerId, email: F.ownerEmail, name: 'NG658 E2E Owner', role: 'TENANT_OWNER', tenantId: F.tenantId });
  await page.goto(`/${copy.locale}/${F.workspaceSlug}/pipeline/${F.withdrawn}`);
  const app = page.getByRole('main');
  await expectHydrated(app.getByRole('heading').first());
  return app;
}

test.describe('Reactivating a withdrawn opportunity whose call has a live one (NG-658 B-1)', () => {
  test.beforeAll(async () => {
    await seedFixture();
  });

  test.afterAll(async () => {
    if (process.env.NG658_E2E_KEEP !== '1') await rollbackFixture();
    await prisma.$disconnect();
  });

  test.beforeEach(async () => {
    // Each test starts with W withdrawn and L live, and no REACTIVATE row.
    await prisma.opportunity.update({ where: { id: F.withdrawn }, data: { status: 'WITHDRAWN' } });
    await prisma.opportunity.update({ where: { id: F.live }, data: { status: 'ACTIVE' } });
    await prisma.decisionLog.deleteMany({ where: { tenantId: F.tenantId, kind: 'REACTIVATE' } });
  });

  for (const copy of [COPY.tr, COPY.en]) {
    for (const vp of VIEWPORTS) {
      test(`[${copy.locale} ${vp.name}] refusal names the live opportunity, links to it, and "reactivate anyway" reactivates`, async ({ page }) => {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        const app = await openWithdrawn(page, copy);

        await app.getByTestId('pipeline-reactivate-open').click();
        await app.getByTestId('pipeline-reactivate-reason').fill(REACTIVATE_REASON);
        await app.getByTestId('pipeline-reactivate-submit').click();

        const error = app.getByTestId('pipeline-reactivate-error');
        await expect(error).toBeVisible({ timeout: 20_000 });
        await expect(error).toContainText(copy.refusal);
        const link = app.getByTestId('pipeline-reactivate-live-link');
        await expect(link).toHaveText(copy.link);
        await expect(link).toHaveAttribute('href', new RegExp(`/pipeline/${F.live}$`));
        await expect(app.getByTestId('pipeline-reactivate-force')).toHaveText(copy.force);
        // The page scrolls inside its own column, so a full-page capture misses the refusal:
        // bring the refusal and its actions into view, then capture the viewport.
        await error.evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await page.screenshot({ path: path.join(SHOTS, `${copy.locale}-${vp.name}-01-refused.png`) });

        // Nothing was written by the refusal.
        expect((await prisma.opportunity.findUniqueOrThrow({ where: { id: F.withdrawn }, select: { status: true } })).status).toBe('WITHDRAWN');
        expect(await prisma.decisionLog.count({ where: { tenantId: F.tenantId, kind: 'REACTIVATE' } })).toBe(0);

        // The link opens the live opportunity.
        await link.click();
        await expect(page).toHaveURL(new RegExp(`/pipeline/${F.live}$`), { timeout: 20_000 });
        await page.goBack();
        const back = page.getByRole('main');
        await expectHydrated(back.getByRole('heading').first());

        // The confirmed second: reactivate anyway.
        await back.getByTestId('pipeline-reactivate-open').click();
        await back.getByTestId('pipeline-reactivate-reason').fill(REACTIVATE_REASON);
        await back.getByTestId('pipeline-reactivate-submit').click();
        await expect(back.getByTestId('pipeline-reactivate-force')).toBeVisible({ timeout: 20_000 });
        await back.getByTestId('pipeline-reactivate-force').click();

        await expect(back.getByTestId('pipeline-withdrawn-warning')).toHaveCount(0, { timeout: 20_000 });
        await expect(back.getByTestId('pipeline-decision-log')).toContainText(copy.kindReactivated);
        expect((await prisma.opportunity.findUniqueOrThrow({ where: { id: F.withdrawn }, select: { status: true } })).status).toBe('ACTIVE');
        const live = await prisma.opportunity.count({
          where: { tenantId: F.tenantId, topicId: F.topic, deletedAt: null, status: { not: 'WITHDRAWN' } },
        });
        expect(live).toBe(2);
      });
    }
  }
});
