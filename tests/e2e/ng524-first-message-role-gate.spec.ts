import { randomUUID } from 'node:crypto';

import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { presentIds } from '../helpers/teardown-guard';
import { shotsDir } from './fixtures/shots';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';

/**
 * NG-524 (Ö-1) on /partners/[pic] — real browser, real DB.
 *
 * With the send switch `first_message_send_enabled` ON and the five Q7 parts saved, a MEMBER (no
 * `send_first_message`) must not see the send form at all: only the "Yetkiniz yok" line. The owner
 * still gets the form. The server's 403 (route.ts) stays the real door; this test covers the screen.
 *
 * The switch is a shared PlatformSetting row and the Q7 parts sit on the demo tenant's settings: both are
 * remembered and put back. The fixture partner rows are removed afterwards.
 */

const RUN = randomUUID().slice(0, 8);
const SHOTS = shotsDir('NG-524-screenshots');
const WORKSPACE = 'main';
const TENANT = 'demo-tenant';
const MEMBER = {
  userId: `e2e-ng524-member-${RUN}`,
  email: `ng524-member-${RUN}@e2e.fabrika.test`,
  role: 'MEMBER' as const,
  tenantId: TENANT,
};
const OWNER = {
  userId: `e2e-ng524-owner-${RUN}`,
  email: `ng524-owner-${RUN}@e2e.fabrika.test`,
  role: 'TENANT_OWNER' as const,
  tenantId: TENANT,
};
const PIC = `NG524-PIC-${RUN}`;
const PROJECT = `NG524-PROJ-${RUN}`;
const ORG_NAME = 'NG524 Örnek Üniversitesi';
const SWITCH = 'first_message_send_enabled';
const NO_PERMISSION_TR = 'Yetkiniz yok';

const Q7 = {
  senderOrganization: 'NG524 Danışmanlık Ltd.',
  senderPerson: 'Ayşe Yılmaz, Proje Koordinatörü',
  dataSource: 'Kurumların kamuya açık web sitelerindeki iletişim bilgileri',
  purpose: 'Ortaklık ve proje konsorsiyumu daveti',
  privacyPolicyUrl: 'https://ng524.example/gizlilik',
} as const;

let switchBefore: { existed: boolean; value: unknown } = { existed: false, value: null };
let settingsBefore: unknown = null;
const startedAt = new Date();

async function setSwitch(on: boolean) {
  await prisma.platformSetting.upsert({ where: { key: SWITCH }, create: { key: SWITCH, value: on }, update: { value: on } });
}

async function rollbackRows() {
  await prisma.cordisParticipation.deleteMany({ where: { organisationId: { in: presentIds([PIC]) } } });
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: { in: presentIds([PIC]) } } });
  await prisma.cordisProject.deleteMany({ where: { id: { in: presentIds([PROJECT]) } } });
}

async function openPartner(page: Page, identity: typeof MEMBER | typeof OWNER) {
  await signInAs(page, { id: identity.userId, email: identity.email, tenantId: identity.tenantId, role: identity.role });
  const url = `/tr/${WORKSPACE}/partners/${PIC}`;
  await page.goto(url);
  await page.waitForURL(`**${url}`, { timeout: 30_000 });
  const email = page.getByTestId('partner-outreach-email');
  await expect(email).toBeVisible({ timeout: 30_000 });
  return email;
}

test.describe.configure({ mode: 'serial' });
test.use({ viewport: { width: 1440, height: 1600 } });

test.beforeAll(async () => {
  const row = await prisma.platformSetting.findUnique({ where: { key: SWITCH }, select: { value: true } });
  switchBefore = { existed: row !== null, value: row?.value ?? null };
  const tenant = await prisma.tenant.findUnique({ where: { id: TENANT }, select: { settings: true } });
  settingsBefore = tenant?.settings ?? null;

  await seedIdentity({ ...MEMBER, workspaceIds: [] });
  await seedIdentity({ ...OWNER, workspaceIds: [] });
  await rollbackRows();
  await prisma.cordisOrganization.create({ data: { organisationId: PIC, name: ORG_NAME, country: 'DE', activityType: 'HES' } });
  await prisma.cordisProject.create({
    data: {
      id: PROJECT,
      acronym: 'NG524',
      title: 'NG524 fixture project',
      framework: 'HORIZON',
      topics: { create: [{ topicCode: 'HORIZON-CL5-2024-D3-01-05', topicTitle: 'Grid flexibility' }] },
    },
  });
  await prisma.cordisParticipation.create({ data: { projectId: PROJECT, organisationId: PIC, role: 'participant' } });

  await setSwitch(true);
  await prisma.tenant.update({
    where: { id: TENANT },
    data: { settings: { ...((settingsBefore ?? {}) as Record<string, unknown>), firstContact: Q7 } },
  });
});

test.afterAll(async () => {
  await rollbackRows();
  await prisma.firstContact.deleteMany({ where: { tenantId: TENANT, createdAt: { gte: startedAt } } });
  await prisma.auditEvent.deleteMany({ where: { tenantId: TENANT, actorId: { in: [MEMBER.userId, OWNER.userId] } } });
  await prisma.tenant.update({ where: { id: TENANT }, data: { settings: (settingsBefore ?? {}) as never } });
  if (switchBefore.existed) {
    await prisma.platformSetting.update({ where: { key: SWITCH }, data: { value: switchBefore.value as never } });
  } else {
    await prisma.platformSetting.deleteMany({ where: { key: SWITCH } });
  }
  await cleanupIdentity([MEMBER.userId, OWNER.userId]);
  await prisma.$disconnect();
});

test('NG-524: switch on, MEMBER (no send_first_message) → no send form, only the "Yetkiniz yok" line', async ({ page }) => {
  test.setTimeout(180_000);
  const email = await openPartner(page, MEMBER);

  await expect(email.getByTestId('first-message-sender')).toHaveCount(0);
  await expect(email.getByTestId('first-message-send')).toHaveCount(0);
  await expect(email.getByTestId('outreach-mailto')).toHaveCount(0);
  const notice = email.getByTestId('first-message-no-permission');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(NO_PERMISSION_TR);
  await email.screenshot({ path: `${SHOTS}/NG-524-partner-yetkisiz.png` });
});

test('NG-524: switch on, TENANT_OWNER → the send form is shown (control for the test above)', async ({ page }) => {
  test.setTimeout(180_000);
  const email = await openPartner(page, OWNER);

  await expect(email.getByTestId('first-message-sender')).toBeVisible();
  await expect(email.getByTestId('first-message-no-permission')).toHaveCount(0);
  await email.screenshot({ path: `${SHOTS}/NG-524-partner-sahip.png` });
});
