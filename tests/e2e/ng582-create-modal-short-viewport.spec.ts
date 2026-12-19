import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';
import trMessages from '../../messages/tr.json';
import enMessages from '../../messages/en.json';

/**
 * NG-582 — the "Fırsatı Oluştur" modal on the pipeline board must stay usable on a short screen.
 *
 * The modal's inner box had no height cap and no scroll. With many suggested topic chips
 * (`getSuggestedTopics`, up to 6, long identifiers wrap onto several lines) the box grew past
 * the viewport, and `items-center` pushed its top and bottom out of the fixed overlay. The submit
 * button ("Fırsatı Oluştur & Ata") then sat outside the visible area and could not be clicked.
 *
 * The check is measured, not assumed: the submit button's box must lie inside the viewport
 * without any scrolling, and a real click on it must save the opportunity.
 */

const SHOTS = shotsDir('NG-582-evidence');

const F = {
  tenantId: 'ng582-e2e-tenant',
  workspaceId: 'ng582-e2e-workspace',
  slug: 'ng582-e2e',
  userId: 'ng582-e2e-user',
  email: 'ng582-e2e@fabrika.test',
  name: 'NG-582 Owner',
  programmeId: 'E2E-NG582',
  callIdentifier: 'E2E-NG582-2099-01',
  topicPrefix: 'NG582-E2E-TOPIC',
  topicCount: 8,
} as const;

const TOPIC_IDS = Array.from({ length: F.topicCount }, (_, i) =>
  `${F.topicPrefix}-${String(i + 1).padStart(2, '0')}-HORIZON-CL4-2099-RESEARCH-AND-INNOVATION-ACTION-WITH-EXTENDED-SCOPE`,
);

/** Two short heights: 720 px (the card's bar) and a shorter laptop window. */
const HEIGHTS = [720, 600] as const;
const LOCALES = ['tr', 'en'] as const;

async function seed() {
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.topic.deleteMany({ where: { identifier: { startsWith: F.topicPrefix } } });
  await prisma.call.deleteMany({ where: { callIdentifier: F.callIdentifier } });
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });

  await prisma.tenant.create({
    data: { id: F.tenantId, name: 'NG-582 e2e', slug: F.slug, country: 'TR', kind: 'ORGANIZATION' },
  });
  await prisma.workspace.create({ data: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG-582', slug: F.slug } });
  await prisma.user.upsert({
    where: { id: F.userId },
    update: { email: F.email, name: F.name },
    create: { id: F.userId, email: F.email, name: F.name, locale: 'tr' },
  });
  await prisma.membership.create({
    data: { userId: F.userId, tenantId: F.tenantId, role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
  });
  await prisma.moduleState.create({
    data: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'ng582-e2e' },
  });

  await prisma.programme.upsert({
    where: { id: F.programmeId },
    update: {},
    create: { id: F.programmeId, name: 'NG-582 E2E programme', sourceKey: 'sedia' },
  });
  const call = await prisma.call.upsert({
    where: { callIdentifier: F.callIdentifier },
    update: { currency: 'EUR' },
    create: { programmeId: F.programmeId, callIdentifier: F.callIdentifier, title: 'NG-582 fixture', currency: 'EUR' },
  });
  // OPEN topics with a future deadline: `getSuggestedTopics` takes the first six of them.
  for (const identifier of TOPIC_IDS) {
    const topic = {
      callId: call.id,
      title: `NG-582 fixture topic ${identifier}`,
      status: 'OPEN' as const,
      deadlines: [{ stage: 1, at: '2099-06-01T16:00:00.000Z', tz: 'Europe/Brussels' }],
      nextDeadlineAt: new Date('2099-06-01T16:00:00.000Z'),
    };
    await prisma.topic.upsert({ where: { identifier }, update: topic, create: { identifier, ...topic } });
  }
}

test.beforeAll(seed);

test.afterAll(async () => {
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.topic.deleteMany({ where: { identifier: { startsWith: F.topicPrefix } } });
  await prisma.call.deleteMany({ where: { callIdentifier: F.callIdentifier } });
  await prisma.programme.deleteMany({ where: { id: F.programmeId } });
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.user.deleteMany({ where: { id: F.userId } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });
  await prisma.$disconnect();
});

async function openCreateForm(page: Page, locale: (typeof LOCALES)[number], height: number) {
  await page.setViewportSize({ width: 1280, height });
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
  await page.goto(`/${locale}/${F.slug}/pipeline`);
  await expect(page.getByTestId('pipeline-board')).toBeVisible({ timeout: 30_000 });

  const add = page.getByTestId('pipeline-add-G0');
  await expectHydrated(add);
  await add.click();

  const form = page.getByTestId('pipeline-create-form');
  await expect(form).toBeVisible({ timeout: 30_000 });
  // The chip list is the first six OPEN topics (long identifiers, wrapped over several lines).
  // Other specs may leave OPEN topics in the DB, so the check is "our chips are there", not an exact count.
  await expect(form.getByRole('button', { name: new RegExp(F.topicPrefix) }).first()).toBeVisible();
  expect(await form.getByRole('button', { name: new RegExp(F.topicPrefix) }).count()).toBeGreaterThanOrEqual(5);
  return form;
}

for (const locale of LOCALES) {
  const T = (locale === 'tr' ? trMessages : enMessages).pipeline.board;

  for (const height of HEIGHTS) {
    test(`${locale} ${height}px: submit button is reachable and saves the opportunity`, async ({ page }) => {
      const form = await openCreateForm(page, locale, height);
      const title = `NG-582 ${locale} ${height}px short-screen opportunity`;
      await page.getByTestId('pipeline-create-title').fill(title);

      const submit = form.getByRole('button', { name: T.create, exact: true });
      await expectHydrated(submit);

      // Without any scrolling, the whole button lies inside the viewport.
      await page.screenshot({ path: `${SHOTS}/${locale}-${height}-before-submit.png` });
      const box = await submit.boundingBox();
      expect(box, 'submit button has a box').not.toBeNull();
      expect(box!.y, 'button top is inside the viewport').toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height, 'button bottom is inside the viewport').toBeLessThanOrEqual(height);

      await submit.click({ timeout: 5_000 });
      await expect(form).toBeHidden({ timeout: 30_000 });

      const saved = await prisma.opportunity.findFirst({ where: { tenantId: F.tenantId, title } });
      expect(saved, 'opportunity row written').not.toBeNull();
    });
  }
}
