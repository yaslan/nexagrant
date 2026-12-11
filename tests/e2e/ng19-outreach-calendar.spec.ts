import { randomUUID } from 'node:crypto';

import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { runOutreachSteps } from '../../src/lib/jobs/tasks/m8-outreach-steps';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';

/**
 * NG-19 (FE-3.3): the Gün 1 / 5 / 10 / 14 calendar on an invited seat, and the "Gönderdim" mark.
 *
 * Real path, no fixture for the draft: the m8-outreach-steps writer drafts day 1, the page shows the
 * calendar from the same rows, and the user marks the draft as sent. The app sends nothing; the
 * row goes DRAFTED → SENT and the calendar line changes.
 */

const RUN = randomUUID().slice(0, 8);
const TENANT = `ng19-cal-tenant-${RUN}`;
const WORKSPACE = `ng19-cal-ws-${RUN}`;
const SLUG = `ng19-cal-${RUN}`;
const USER = `ng19-cal-user-${RUN}`;
const EMAIL = `ng19-cal-${RUN}@fabrika.test`;
// B-1: a PIPELINE_MANAGER sees the calendar (view_proposal) but may not mark a draft (send_first_message).
const PM_USER = `ng19-cal-pm-${RUN}`;
const PM_EMAIL = `ng19-cal-pm-${RUN}@fabrika.test`;
const OPP = `ng19-cal-opp-${RUN}`;
const SEAT = `ng19-cal-seat-${RUN}`;
const SERIES = `ng19-cal-series-${RUN}`;
const PIC = `NG19-PIC-${RUN}`;
const ORG_NAME = 'NG19 Örnek Kurum';
const PROJECT_TITLE = `NG19 Takvim Projesi ${RUN}`;

const SHOTS = shotsDir('NG-19-screenshots');

async function rollback() {
  await prisma.outreachStep.deleteMany({ where: { tenantId: TENANT } });
  await prisma.consortiumSeat.deleteMany({ where: { tenantId: TENANT } });
  await prisma.opportunity.deleteMany({ where: { tenantId: TENANT } });
  await prisma.moduleState.deleteMany({ where: { tenantId: TENANT } });
  await prisma.subscription.deleteMany({ where: { tenantId: TENANT } });
  await prisma.membership.deleteMany({ where: { tenantId: TENANT } });
  await prisma.user.deleteMany({ where: { id: { in: [USER, PM_USER] } } });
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
  await prisma.user.create({ data: { id: PM_USER, email: PM_EMAIL, name: `${SLUG}-pm`, locale: 'tr' } });
  await prisma.membership.create({ data: { userId: PM_USER, tenantId: TENANT, role: 'PIPELINE_MANAGER', workspaceIds: [WORKSPACE] } });
  await prisma.subscription.create({ data: { tenantId: TENANT, planId: 'pro', status: 'ACTIVE' } });
  await prisma.moduleState.create({ data: { tenantId: TENANT, moduleId: 'M8', status: 'ON', changedBy: 'ng19-calendar-e2e' } });
  await prisma.cordisOrganization.create({ data: { organisationId: PIC, name: ORG_NAME, country: 'DE' } });
  await prisma.opportunity.create({
    data: { id: OPP, tenantId: TENANT, workspaceId: WORKSPACE, title: PROJECT_TITLE, stage: 'G0', status: 'ACTIVE' },
  });
  await prisma.consortiumSeat.create({
    data: { id: SEAT, tenantId: TENANT, opportunityId: OPP, roleKey: 'research', required: true, organizationId: PIC, status: 'INVITED' },
  });
  // The invitation of one minute ago: day 1 is due, the reminders and the close are planned.
  const invitedAt = Date.now() - 60_000;
  const day = (d: number) => new Date(invitedAt + (d - 1) * 86_400_000);
  await prisma.outreachStep.createMany({
    data: [1, 5, 10, 14].map((d) => ({
      tenantId: TENANT,
      seatId: SEAT,
      organizationId: PIC,
      seriesId: SERIES,
      day: d,
      dueAt: day(d),
      status: 'PENDING' as const,
    })),
  });
  // The real writer drafts day 1 (autoSend off, as in production by default).
  const result = await runOutreachSteps({ now: new Date(), autoSend: false, tenantIds: [TENANT] });
  expect(result.tenantsFailed).toBe(0);
  expect(result.drafted).toBe(1);
});

test.afterAll(async () => {
  await rollback();
  await prisma.$disconnect();
});

test('NG-19 FE-3.3: the calendar shows day 1 ready; "Gönderdim" marks it SENT and the line changes', async ({ page }) => {
  test.setTimeout(180_000);
  await signInAs(page, { id: USER, email: EMAIL, role: 'TENANT_OWNER', tenantId: TENANT });
  await page.goto(`/tr/${SLUG}/pipeline/${OPP}/consortium`);

  const card = page.getByTestId('m8-builder-seat-research');
  const calendar = card.getByTestId('seat-outreach-calendar');
  await expect(calendar).toBeVisible({ timeout: 30_000 });

  // The four days, in order, with the planned ones and the ready draft.
  const days = calendar.getByTestId('outreach-calendar-day');
  await expect(days).toHaveCount(4);
  await expect(days.nth(0)).toHaveAttribute('data-line', 'DRAFT_READY');
  await expect(days.nth(0)).toContainText('Gün 1');
  await expect(days.nth(1)).toHaveAttribute('data-line', 'PLANNED');
  await expect(days.nth(2)).toHaveAttribute('data-line', 'PLANNED');
  await expect(days.nth(3)).toHaveAttribute('data-line', 'PLANNED');
  await expect(calendar).toContainText('Gün 14');
  // Due time is shown in Europe/Brussels, as on the drafts list.
  await expect(days.nth(0).getByText('Brüksel saati')).toBeVisible();

  await page.screenshot({ path: `${SHOTS}/NG-19-takvim-once-tr.png`, fullPage: false });

  // The mark: the draft is the user's to record as sent.
  const mark = calendar.getByTestId('outreach-mark-sent');
  await expect(mark).toHaveCount(1);
  await mark.click();
  await expect(days.nth(0)).toHaveAttribute('data-line', 'MARKED_SENT', { timeout: 30_000 });
  await expect(calendar.getByTestId('outreach-mark-sent')).toHaveCount(0);
  await expect(days.nth(0)).toContainText('Gönderildi (siz işaretlediniz)');
  await expect(calendar.getByTestId('outreach-mark-sent-failed')).toHaveCount(0);

  // The row is SENT in the database, and the remaining reminders are still PENDING (not drafted).
  const steps = await prisma.outreachStep.findMany({ where: { seatId: SEAT }, select: { day: true, status: true }, orderBy: { day: 'asc' } });
  expect(steps.map((s) => [s.day, s.status])).toEqual([
    [1, 'SENT'],
    [5, 'PENDING'],
    [10, 'PENDING'],
    [14, 'PENDING'],
  ]);

  // After a reload the mark is kept (it is data, not a client state).
  await page.reload();
  await expect(card.getByTestId('seat-outreach-calendar').getByTestId('outreach-calendar-day').nth(0)).toHaveAttribute('data-line', 'MARKED_SENT');
  await page.screenshot({ path: `${SHOTS}/NG-19-takvim-sonra-tr.png`, fullPage: false });
});

test('NG-19 FE-3.3 (EN): the same calendar in English', async ({ page }) => {
  test.setTimeout(180_000);
  // The first test marked day 1; this run needs a fresh draft, so the step goes back to DRAFTED.
  await prisma.outreachStep.updateMany({ where: { seatId: SEAT, day: 1 }, data: { status: 'DRAFTED', doneAt: null } });
  await signInAs(page, { id: USER, email: EMAIL, role: 'TENANT_OWNER', tenantId: TENANT });
  await page.goto(`/en/${SLUG}/pipeline/${OPP}/consortium`);

  const calendar = page.getByTestId('m8-builder-seat-research').getByTestId('seat-outreach-calendar');
  await expect(calendar).toBeVisible({ timeout: 30_000 });
  await expect(calendar).toContainText('Follow-up calendar');
  await expect(calendar.getByTestId('outreach-calendar-day').nth(0)).toContainText('Draft ready');
  await expect(calendar.getByTestId('outreach-mark-sent')).toContainText('I sent it');
  await page.screenshot({ path: `${SHOTS}/NG-19-calendar-en.png`, fullPage: false });
});

test('NG-19 FE-3.3 (mobile 390px): the calendar stays readable and the mark is reachable', async ({ page }) => {
  test.setTimeout(180_000);
  await prisma.outreachStep.updateMany({ where: { seatId: SEAT, day: 1 }, data: { status: 'DRAFTED', doneAt: null } });
  await page.setViewportSize({ width: 390, height: 900 });
  await signInAs(page, { id: USER, email: EMAIL, role: 'TENANT_OWNER', tenantId: TENANT });
  await page.goto(`/tr/${SLUG}/pipeline/${OPP}/consortium`);
  const calendar = page.getByTestId('m8-builder-seat-research').getByTestId('seat-outreach-calendar');
  await expect(calendar).toBeVisible({ timeout: 30_000 });
  const mark = calendar.getByTestId('outreach-mark-sent');
  await mark.scrollIntoViewIfNeeded();
  await expect(mark).toBeVisible();
  const box = await mark.boundingBox();
  // Touch target: at least 24px high (WCAG 2.2 AA minimum target size).
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(24);
  // No horizontal overflow on the card at phone width.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.screenshot({ path: `${SHOTS}/NG-19-takvim-mobil-tr.png`, fullPage: false });
});

test('NG-19 B-1: a PIPELINE_MANAGER sees the calendar but no "Gönderdim" button', async ({ page }) => {
  test.setTimeout(180_000);
  await prisma.outreachStep.updateMany({ where: { seatId: SEAT, day: 1 }, data: { status: 'DRAFTED', doneAt: null } });
  await page.setViewportSize({ width: 1440, height: 2000 });
  await signInAs(page, { id: PM_USER, email: PM_EMAIL, role: 'PIPELINE_MANAGER', tenantId: TENANT });
  await page.goto(`/tr/${SLUG}/pipeline/${OPP}/consortium`);

  const calendar = page.getByTestId('m8-builder-seat-research').getByTestId('seat-outreach-calendar');
  await expect(calendar).toBeVisible({ timeout: 30_000 });
  await expect(calendar.getByTestId('outreach-calendar-day').nth(0)).toHaveAttribute('data-line', 'DRAFT_READY');
  await expect(calendar.getByTestId('outreach-mark-sent')).toHaveCount(0);
  await expect(calendar.getByTestId('outreach-mark-sent-failed')).toHaveCount(0);

  // The refusal is not reachable from the screen, so the row stays DRAFTED.
  const row = await prisma.outreachStep.findFirst({ where: { seatId: SEAT, day: 1 }, select: { status: true } });
  expect(row?.status).toBe('DRAFTED');
});
