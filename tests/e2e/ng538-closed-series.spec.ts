import { randomUUID } from 'node:crypto';

import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';

/**
 * NG-538: a closed outreach series is not markable. The seat is still INVITED, the same organisation,
 * and day 1 was drafted and never marked. The series then ended unanswered (the close step DONE,
 * NO_RESPONSE). The old code still showed "Gönderdim" on that draft. The open series of the other seat
 * keeps the button.
 *
 * Rows are written directly (no writer run): the state under test is the series state, not the drafting.
 */

const RUN = randomUUID().slice(0, 8);
const TENANT = `ng538-tenant-${RUN}`;
const WORKSPACE = `ng538-ws-${RUN}`;
const SLUG = `ng538-${RUN}`;
const USER = `ng538-user-${RUN}`;
const EMAIL = `ng538-${RUN}@fabrika.test`;
const OPP = `ng538-opp-${RUN}`;
const SEAT_CLOSED = `ng538-seat-closed-${RUN}`;
const SEAT_OPEN = `ng538-seat-open-${RUN}`;
const SERIES_CLOSED = `ng538-series-closed-${RUN}`;
const SERIES_OPEN = `ng538-series-open-${RUN}`;
const PIC_CLOSED = `NG538-PIC-A-${RUN}`;
const PIC_OPEN = `NG538-PIC-B-${RUN}`;
const PROJECT_TITLE = `NG538 Kapanmış Seri ${RUN}`;

const SHOTS = shotsDir('NG-538-screenshots');

async function rollback() {
  await prisma.outreachStep.deleteMany({ where: { tenantId: TENANT } });
  await prisma.consortiumSeat.deleteMany({ where: { tenantId: TENANT } });
  await prisma.opportunity.deleteMany({ where: { tenantId: TENANT } });
  await prisma.moduleState.deleteMany({ where: { tenantId: TENANT } });
  await prisma.subscription.deleteMany({ where: { tenantId: TENANT } });
  await prisma.membership.deleteMany({ where: { tenantId: TENANT } });
  await prisma.user.deleteMany({ where: { id: USER } });
  await prisma.workspace.deleteMany({ where: { tenantId: TENANT } });
  await prisma.tenant.deleteMany({ where: { id: TENANT } });
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: { in: [PIC_CLOSED, PIC_OPEN] } } });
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
  await prisma.moduleState.create({ data: { tenantId: TENANT, moduleId: 'M8', status: 'ON', changedBy: 'ng538-closed-series-e2e' } });
  await prisma.cordisOrganization.createMany({
    data: [
      { organisationId: PIC_CLOSED, name: 'NG538 Kapanmış Kurum', country: 'DE' },
      { organisationId: PIC_OPEN, name: 'NG538 Açık Kurum', country: 'FR' },
    ],
  });
  await prisma.opportunity.create({
    data: { id: OPP, tenantId: TENANT, workspaceId: WORKSPACE, title: PROJECT_TITLE, stage: 'G0', status: 'ACTIVE' },
  });
  await prisma.consortiumSeat.createMany({
    data: [
      { id: SEAT_CLOSED, tenantId: TENANT, opportunityId: OPP, roleKey: 'research', required: true, organizationId: PIC_CLOSED, status: 'INVITED' },
      { id: SEAT_OPEN, tenantId: TENANT, opportunityId: OPP, roleKey: 'dissemination', required: true, organizationId: PIC_OPEN, status: 'INVITED' },
    ],
  });

  // Closed: day 1 drafted and never marked; the reminders were cancelled as MISSED; the close step ended (NO_RESPONSE).
  const past = Date.now() - 20 * 86_400_000;
  const dueAt = (d: number) => new Date(past + (d - 1) * 86_400_000);
  const closedRows = [
    { day: 1, status: 'DRAFTED' as const, outcome: null },
    { day: 5, status: 'CANCELLED' as const, outcome: 'MISSED' as const },
    { day: 10, status: 'CANCELLED' as const, outcome: 'MISSED' as const },
    { day: 14, status: 'DONE' as const, outcome: 'NO_RESPONSE' as const },
  ];
  await prisma.outreachStep.createMany({
    data: closedRows.map((r) => ({
      tenantId: TENANT,
      seatId: SEAT_CLOSED,
      organizationId: PIC_CLOSED,
      seriesId: SERIES_CLOSED,
      day: r.day,
      dueAt: dueAt(r.day),
      status: r.status,
      outcome: r.outcome,
      doneAt: r.status === 'DRAFTED' ? null : new Date(),
    })),
  });

  // Open: day 1 drafted, the rest still planned. This is the control: the button must stay here.
  const now = Date.now();
  await prisma.outreachStep.createMany({
    data: [1, 5, 10, 14].map((d) => ({
      tenantId: TENANT,
      seatId: SEAT_OPEN,
      organizationId: PIC_OPEN,
      seriesId: SERIES_OPEN,
      day: d,
      dueAt: new Date(now + (d - 1) * 86_400_000),
      status: d === 1 ? ('DRAFTED' as const) : ('PENDING' as const),
    })),
  });
});

test.afterAll(async () => {
  await rollback();
  await prisma.$disconnect();
});

test('NG-538: the closed series shows no "Gönderdim"; the open series of another seat keeps it', async ({ page }) => {
  test.setTimeout(180_000);
  await signInAs(page, { id: USER, email: EMAIL, role: 'TENANT_OWNER', tenantId: TENANT });
  await page.goto(`/tr/${SLUG}/pipeline/${OPP}/consortium`);

  const closedCard = page.getByTestId('m8-builder-seat-research');
  const openCard = page.getByTestId('m8-builder-seat-dissemination');

  // Closed series: the calendar is there and its day 1 line is readable, but nothing can be marked.
  const closedCalendar = closedCard.getByTestId('seat-outreach-calendar');
  await expect(closedCalendar).toBeVisible({ timeout: 30_000 });
  await expect(closedCalendar.getByTestId('outreach-calendar-day').nth(0)).toHaveAttribute('data-line', 'DRAFT_READY');
  await expect(closedCalendar.getByTestId('outreach-mark-sent')).toHaveCount(0);
  // The drafts list does not offer the closed series' draft either.
  await expect(closedCard.getByTestId('seat-outreach-drafts')).toHaveCount(0);

  // Open series: the same calendar line, and the button is there.
  const openCalendar = openCard.getByTestId('seat-outreach-calendar');
  await expect(openCalendar).toBeVisible({ timeout: 30_000 });
  await expect(openCalendar.getByTestId('outreach-calendar-day').nth(0)).toHaveAttribute('data-line', 'DRAFT_READY');
  await expect(openCalendar.getByTestId('outreach-mark-sent')).toHaveCount(1);

  await page.screenshot({ path: `${SHOTS}/NG-538-kapanmis-seri-tr.png`, fullPage: false });

  // The closed series' row is untouched: nothing was written by the page.
  const closedRow = await prisma.outreachStep.findFirst({ where: { seatId: SEAT_CLOSED, day: 1 }, select: { status: true, doneAt: true } });
  expect(closedRow?.status).toBe('DRAFTED');
  expect(closedRow?.doneAt).toBeNull();
});
