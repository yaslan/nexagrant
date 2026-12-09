import { randomUUID } from 'node:crypto';

import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { runOutreachSteps } from '../../src/lib/jobs/tasks/m8-outreach-steps';
import { expectHydrated } from './fixtures/hydration';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';

/**
 * NG-422 (K2-3): a DRAFTED follow-up step is visible on the invited seat, and its mailto link opens the
 * user's own mail client with the right organisation and project in it. Nothing is sent.
 *
 * The draft is written by the real writer (`runOutreachSteps`, the m8-outreach-steps job), not by a
 * fixture: the day-1 step is due, the job drafts it, and the consortium page shows it.
 */

const RUN = randomUUID().slice(0, 8);
const TENANT = `ng422-drafts-tenant-${RUN}`;
const WORKSPACE = `ng422-drafts-ws-${RUN}`;
const SLUG = `ng422-drafts-${RUN}`;
const USER = `ng422-drafts-user-${RUN}`;
const EMAIL = `ng422-drafts-${RUN}@fabrika.test`;
const OPP = `ng422-drafts-opp-${RUN}`;
const SEAT = `ng422-drafts-seat-${RUN}`;
const SERIES = `ng422-drafts-series-${RUN}`;
const PIC = `NG422-PIC-${RUN}`;
const ORG_NAME = 'NG422 Örnek Kurum';
const PROJECT_TITLE = `NG422 Şebeke Esnekliği ${RUN}`;

const SHOTS = shotsDir('NG-422-screenshots');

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
  await prisma.moduleState.create({ data: { tenantId: TENANT, moduleId: 'M8', status: 'ON', changedBy: 'ng422-drafts-e2e' } });
  await prisma.cordisOrganization.create({ data: { organisationId: PIC, name: ORG_NAME, country: 'DE' } });
  await prisma.opportunity.create({
    data: { id: OPP, tenantId: TENANT, workspaceId: WORKSPACE, title: PROJECT_TITLE, stage: 'G0', status: 'ACTIVE' },
  });
  await prisma.consortiumSeat.create({
    data: { id: SEAT, tenantId: TENANT, opportunityId: OPP, roleKey: 'research', required: true, organizationId: PIC, status: 'INVITED' },
  });
  // The invitation of one minute ago: day 1 is due, the reminders are not.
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

  // The real writer: day 1 is due, so the job drafts it (autoSend off, as in production by default).
  const result = await runOutreachSteps({ now: new Date(), autoSend: false, tenantIds: [TENANT] });
  expect(result.tenantsFailed).toBe(0);
  expect(result.drafted).toBe(1);
});

test.afterAll(async () => {
  await rollback();
  await prisma.$disconnect();
});

test('NG-422 K2-3: the drafted invitation is on the seat, and its mail link carries the organisation and project', async ({ page }) => {
  test.setTimeout(180_000);
  await signInAs(page, { id: USER, email: EMAIL, role: 'TENANT_OWNER', tenantId: TENANT });
  await page.goto(`/tr/${SLUG}/pipeline/${OPP}/consortium`);

  const card = page.getByTestId('m8-builder-seat-research');
  const drafts = card.getByTestId('seat-outreach-drafts');
  await expect(drafts).toBeVisible({ timeout: 30_000 });
  await expect(drafts.getByTestId('seat-outreach-draft')).toHaveCount(1);
  await expect(drafts).toContainText('Davet (1. gün)');
  await expect(drafts).toContainText('Taslak');
  // Due time is shown in Europe/Brussels, labelled as such.
  await expect(drafts.getByTestId('outreach-due')).toContainText('Brüksel saati');

  const link = drafts.getByTestId('seat-outreach-mailto');
  await expectHydrated(link);
  const href = await link.getAttribute('href');
  expect(href).not.toBeNull();
  // Empty recipient: the user picks the address in their own mail client.
  expect(href!.startsWith('mailto:?subject=')).toBe(true);
  const mail = new URL(href!);
  expect(mail.pathname).toBe('');
  expect(mail.searchParams.get('subject')).toContain(PROJECT_TITLE);
  // The page is tr: the body is the Turkish invite template, filled with the organisation name.
  expect(mail.searchParams.get('body')).toContain(`Sayın ${ORG_NAME} ekibi,`);

  // Keyboard reaches the link and it can be focused.
  await link.focus();
  await expect(link).toBeFocused();

  await page.screenshot({ path: `${SHOTS}/NG-422-taslak-tr.png`, fullPage: false });

  // Nothing was sent: the step is still DRAFTED, and no step of the seat is SENT.
  const steps = await prisma.outreachStep.findMany({ where: { seatId: SEAT }, select: { day: true, status: true }, orderBy: { day: 'asc' } });
  expect(steps.map((s) => [s.day, s.status])).toEqual([
    [1, 'DRAFTED'],
    [5, 'PENDING'],
    [10, 'PENDING'],
    [14, 'PENDING'],
  ]);
});
