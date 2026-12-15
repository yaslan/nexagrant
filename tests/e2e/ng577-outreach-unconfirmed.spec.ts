import { randomUUID } from 'node:crypto';

import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';

/**
 * NG-577: a send nobody could confirm on the seat's calendar. The app does not mail it again; the user
 * says "Gönderdim" or "Taslağa al". The rows are seeded: no sender is wired, so the app cannot make one.
 */

const RUN = randomUUID().slice(0, 8);
const TENANT = `ng577-tenant-${RUN}`;
const WORKSPACE = `ng577-ws-${RUN}`;
const SLUG = `ng577-${RUN}`;
const USER = `ng577-user-${RUN}`;
const EMAIL = `ng577-${RUN}@fabrika.test`;
const OPP = `ng577-opp-${RUN}`;
const SEAT = `ng577-seat-${RUN}`;
const PIC = `NG577-PIC-${RUN}`;

const SHOTS = shotsDir('NG-577-screenshots');
const day1 = { seatId: SEAT, day: 1 };

async function rollback() {
  await prisma.outreachStep.deleteMany({ where: { tenantId: TENANT } });
  await prisma.auditEvent.deleteMany({ where: { tenantId: TENANT } });
  await prisma.consortiumSeat.deleteMany({ where: { tenantId: TENANT } });
  await prisma.opportunity.deleteMany({ where: { tenantId: TENANT } });
  await prisma.moduleState.deleteMany({ where: { tenantId: TENANT } });
  await prisma.subscription.deleteMany({ where: { tenantId: TENANT } });
  await prisma.membership.deleteMany({ where: { tenantId: TENANT } });
  await prisma.user.deleteMany({ where: { id: USER } });
  await prisma.workspace.deleteMany({ where: { tenantId: TENANT } });
  await prisma.tenant.deleteMany({ where: { id: TENANT } });
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: PIC } });
}

test.describe.configure({ mode: 'serial' });
test.use({ viewport: { width: 1440, height: 2000 } });

test.beforeAll(async () => {
  await rollback();
  await prisma.tenant.create({ data: { id: TENANT, name: SLUG, slug: SLUG, country: 'TR', orgType: 'SME', kind: 'ORGANIZATION' } });
  await prisma.workspace.create({ data: { id: WORKSPACE, tenantId: TENANT, name: SLUG, slug: SLUG } });
  await prisma.user.create({ data: { id: USER, email: EMAIL, name: SLUG, locale: 'tr' } });
  await prisma.membership.create({ data: { userId: USER, tenantId: TENANT, role: 'TENANT_OWNER', workspaceIds: [WORKSPACE] } });
  await prisma.subscription.create({ data: { tenantId: TENANT, planId: 'pro', status: 'ACTIVE' } });
  await prisma.moduleState.create({ data: { tenantId: TENANT, moduleId: 'M8', status: 'ON', changedBy: 'ng577-e2e' } });
  await prisma.cordisOrganization.create({ data: { organisationId: PIC, name: 'NG577 Örnek Kurum', country: 'DE' } });
  await prisma.opportunity.create({
    data: { id: OPP, tenantId: TENANT, workspaceId: WORKSPACE, title: `NG577 ${RUN}`, stage: 'G0', status: 'ACTIVE' },
  });
  await prisma.consortiumSeat.create({
    data: { id: SEAT, tenantId: TENANT, opportunityId: OPP, roleKey: 'research', required: true, organizationId: PIC, status: 'INVITED' },
  });
  const invitedAt = Date.now() - 60_000;
  await prisma.outreachStep.createMany({
    data: [1, 5, 10, 14].map((d) => ({
      tenantId: TENANT,
      seatId: SEAT,
      organizationId: PIC,
      seriesId: `ng577-series-${RUN}`,
      day: d,
      dueAt: new Date(invitedAt + (d - 1) * 86_400_000),
      status: 'PENDING' as const,
    })),
  });
});

test.beforeEach(async () => {
  await prisma.outreachStep.updateMany({
    where: day1,
    data: { status: 'SEND_UNCONFIRMED', sendClaimToken: `claim-${RUN}`, sendClaimedAt: new Date(Date.now() - 3_600_000), sendAcceptedAt: null },
  });
});

test.afterAll(async () => {
  await rollback();
  await prisma.$disconnect();
});

async function openCalendar(page: Page, locale: 'tr' | 'en') {
  await signInAs(page, { id: USER, email: EMAIL, role: 'TENANT_OWNER', tenantId: TENANT });
  await page.goto(`/${locale}/${SLUG}/pipeline/${OPP}/consortium`);
  const calendar = page.getByTestId('m8-builder-seat-research').getByTestId('seat-outreach-calendar');
  await expect(calendar).toBeVisible({ timeout: 30_000 });
  const first = calendar.getByTestId('outreach-calendar-day').nth(0);
  await expect(first).toHaveAttribute('data-line', 'SEND_UNCONFIRMED');
  return { calendar, first };
}

const audit = () =>
  prisma.auditEvent.findMany({ where: { tenantId: TENANT }, select: { type: true, actorId: true }, orderBy: { createdAt: 'asc' } });

test('NG-577 (TR): "Taslağa al" gives the unconfirmed step back as a ready draft', async ({ page }) => {
  test.setTimeout(180_000);
  const { calendar, first } = await openCalendar(page, 'tr');
  await expect(first).toContainText('Gönderildiği doğrulanamadı');
  await expect(first.getByTestId('outreach-unconfirmed-hint')).toContainText('yeniden göndermez');
  await page.screenshot({ path: `${SHOTS}/NG-577-dogrulanamadi-tr.png` });

  await first.getByTestId('outreach-return-to-draft').click();
  await expect(first).toHaveAttribute('data-line', 'DRAFT_READY', { timeout: 30_000 });
  await expect(calendar.getByTestId('outreach-return-to-draft')).toHaveCount(0);
  await expect(calendar.getByTestId('outreach-mark-sent')).toHaveCount(1);
  expect((await prisma.outreachStep.findFirstOrThrow({ where: day1 })).status).toBe('DRAFTED');
  expect(await audit()).toEqual([{ type: 'outreach.step.returned_to_draft', actorId: USER }]);
  await page.screenshot({ path: `${SHOTS}/NG-577-taslaga-alindi-tr.png` });
});

test('NG-577 (EN): "I sent it" closes the unconfirmed step, and the app\'s own send reads differently', async ({ page }) => {
  test.setTimeout(180_000);
  const { calendar, first } = await openCalendar(page, 'en');
  await expect(first).toContainText('Sending could not be confirmed');
  await expect(first.getByTestId('outreach-return-to-draft')).toContainText('Back to draft');
  await page.screenshot({ path: `${SHOTS}/NG-577-unconfirmed-en.png` });

  await first.getByTestId('outreach-mark-sent').click();
  await expect(first).toHaveAttribute('data-line', 'MARKED_SENT', { timeout: 30_000 });
  await expect(calendar.getByTestId('outreach-return-to-draft')).toHaveCount(0);
  expect((await prisma.outreachStep.findFirstOrThrow({ where: day1 })).status).toBe('SENT');

  await prisma.outreachStep.updateMany({ where: day1, data: { sendAcceptedAt: new Date() } });
  await page.reload();
  await expect(first).toHaveAttribute('data-line', 'APP_SENT', { timeout: 30_000 });
  await expect(first).toContainText('Sent (by the app)');
});

test('NG-577 (mobile 390px): both actions are reachable and nothing overflows', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 390, height: 900 });
  const { first } = await openCalendar(page, 'tr');
  for (const id of ['outreach-mark-sent', 'outreach-return-to-draft']) {
    const button = first.getByTestId(id);
    await button.scrollIntoViewIfNeeded();
    expect((await button.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(24);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: `${SHOTS}/NG-577-mobil-tr.png` });
});
