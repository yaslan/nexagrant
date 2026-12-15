import { randomUUID } from 'node:crypto';

import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { runOutreachSteps } from '../../src/lib/jobs/tasks/m8-outreach-steps';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';

/**
 * NG-422 (K2-3): a DRAFTED follow-up step is visible on the invited seat. NG-512: with the send switch
 * off its mailto link opens the user's own mail client with the right organisation and project in it;
 * with the switch on the app's own send replaces it. Nothing is sent here.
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

// The five lawyer Q7 parts, in the shape the settings page saves (Tenant.settings.firstContact).
const Q7_SETTINGS = {
  firstContact: {
    senderOrganization: 'NG422 Gönderen Kurum',
    senderPerson: 'NG422 Koordinatör',
    dataSource: 'Kurumların kamuya açık iletişim bilgileri',
    purpose: 'Konsorsiyum daveti',
    privacyPolicyUrl: 'https://example.com/gizlilik',
  },
};

// NG-97: the send switch is a shared PlatformSetting row. Remember it, set it per test, put it back.
const SWITCH = 'first_message_send_enabled';
let switchBefore: { existed: boolean; value: boolean } = { existed: false, value: false };
async function setSwitch(on: boolean) {
  await prisma.platformSetting.upsert({ where: { key: SWITCH }, create: { key: SWITCH, value: on }, update: { value: on } });
}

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
  const row = await prisma.platformSetting.findUnique({ where: { key: SWITCH }, select: { value: true } });
  switchBefore = { existed: row !== null, value: row?.value === true };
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
  if (switchBefore.existed) await setSwitch(switchBefore.value);
  else await prisma.platformSetting.deleteMany({ where: { key: SWITCH } });
  await prisma.$disconnect();
});

test('NG-422 K2-3 / NG-512: the drafted invitation is on the seat; with the switch off it has a mailto link and no send control', async ({ page }) => {
  test.setTimeout(180_000);
  await signInAs(page, { id: USER, email: EMAIL, role: 'TENANT_OWNER', tenantId: TENANT });
  await page.goto(`/tr/${SLUG}/pipeline/${OPP}/consortium`);

  const card = page.getByTestId('m8-builder-seat-research');
  const drafts = card.getByTestId('seat-outreach-drafts');
  await expect(drafts).toBeVisible({ timeout: 30_000 });
  await expect(drafts.getByTestId('seat-outreach-draft')).toHaveCount(1);
  await expect(drafts).toContainText('Davet (1. gün)');
  await expect(drafts).toContainText('Taslak');
  // The draft carries the project title (the subject of the invite).
  await expect(drafts.getByTestId('seat-outreach-draft')).toContainText(PROJECT_TITLE);
  // Due time is shown in Europe/Brussels, labelled as such.
  await expect(drafts.getByTestId('outreach-due')).toContainText('Brüksel saati');

  // NG-512 (K-591294 = A): with the switch OFF the draft gets a mailto link to the user's own mail
  // program, built from the same subject and body; the app's send form is not on the screen.
  // NG-525: the mailto link needs the five Q7 parts (a missing part closes it), so they are saved first.
  await prisma.tenant.update({ where: { id: TENANT }, data: { settings: Q7_SETTINGS as never } });
  await setSwitch(false);
  await page.reload();
  await expect(drafts.getByTestId('seat-outreach-draft')).toHaveCount(1);
  const mailto = drafts.getByTestId('outreach-mailto');
  await expect(mailto).toHaveCount(1);
  await expect(mailto).toBeVisible();
  await expect(mailto).toHaveText('E-posta programında aç');
  await expect(drafts.getByTestId('first-message-sender')).toHaveCount(0);
  await expect(drafts.getByTestId('first-message-send')).toHaveCount(0);
  const href = (await mailto.getAttribute('href')) ?? '';
  expect(href.startsWith('mailto:?subject=')).toBe(true);
  const [subjectPart = '', bodyPart = ''] = href.slice('mailto:?subject='.length).split('&body=');
  const subject = decodeURIComponent(subjectPart);
  const body = decodeURIComponent(bodyPart);
  // Same draft as on screen: the subject line shown on the card, the TR invite body with the org name.
  await expect(drafts.getByTestId('seat-outreach-draft')).toContainText(subject);
  expect(subject).toContain(PROJECT_TITLE);
  expect(body).toContain(`Sayın ${ORG_NAME} ekibi,`);
  expect(body).toContain('\r\n'); // RFC 6068 line ends
  expect(href).not.toContain('@'); // empty recipient, no address in the link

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

test('NG-97 (NG-422 follow-up): with the switch on, the draft shows the app send; the Q7 warning clears once the parts are saved', async ({ page }) => {
  // Precondition of this test: no Q7 parts yet (the mailto test above saved them).
  await prisma.tenant.update({ where: { id: TENANT }, data: { settings: {} } });
  test.setTimeout(180_000);
  await signInAs(page, { id: USER, email: EMAIL, role: 'TENANT_OWNER', tenantId: TENANT });
  await setSwitch(true);
  await page.goto(`/tr/${SLUG}/pipeline/${OPP}/consortium`);

  const card = page.getByTestId('m8-builder-seat-research');
  const drafts = card.getByTestId('seat-outreach-drafts');
  await expect(drafts.getByTestId('seat-outreach-draft')).toHaveCount(1, { timeout: 30_000 });

  // No Q7 parts yet: the send control is there, closed, and names what is missing.
  const send = drafts.getByTestId('seat-outreach-send');
  await expect(send).toBeVisible();
  await expect(send.getByTestId('first-message-missing')).toBeVisible();
  await expect(send.getByTestId('first-message-send')).toBeDisabled();
  await expect(drafts.getByTestId('outreach-mailto')).toHaveCount(0);
  await expect(drafts.locator('a[href^="mailto:"]')).toHaveCount(0);
  // The preview is the TR invite template filled with the organisation name (the page is tr).
  await expect(send.getByTestId('first-message-sender')).toContainText(`Sayın ${ORG_NAME} ekibi,`);

  // The five parts are saved (the settings page does this through saveFirstContactAction; the e2e of
  // that page is ng511-first-message-settings.spec.ts). Here the same shape is written directly.
  await prisma.tenant.update({
    where: { id: TENANT },
    data: {
      settings: {
        firstContact: {
          senderOrganization: 'NG422 Gönderen Kurum',
          senderPerson: 'NG422 Koordinatör',
          dataSource: 'Kurumların kamuya açık iletişim bilgileri',
          purpose: 'Konsorsiyum daveti',
          privacyPolicyUrl: 'https://example.com/gizlilik',
        },
      },
    },
  });
  await page.reload();
  await expect(send.getByTestId('first-message-missing')).toHaveCount(0, { timeout: 30_000 });
  // The recipient box is there and the send button is still closed until an address is typed.
  const recipient = send.getByTestId('first-message-recipient');
  await expect(recipient).toBeVisible();
  // Keyboard reaches the recipient box and it can be focused (the replacement of the old mailto focus check).
  await recipient.focus();
  await expect(recipient).toBeFocused();
  await expect(send.getByTestId('first-message-send')).toBeDisabled();
  await expect(drafts.getByTestId('outreach-mailto')).toHaveCount(0);

  await setSwitch(false);
});
