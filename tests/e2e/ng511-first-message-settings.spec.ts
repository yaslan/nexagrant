import { randomUUID } from 'node:crypto';

import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { runOutreachSteps } from '../../src/lib/jobs/tasks/m8-outreach-steps';
import { expectHydrated } from './fixtures/hydration';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';

/**
 * NG-511: the tenant owner/admin enters the five lawyer Q7 parts of the first message in tenant
 * settings (`Tenant.settings.firstContact`). After saving, the consortium candidate screen no longer
 * shows the missing-field warning and the send button can be enabled (a recipient is typed). The
 * send itself is NOT clicked: nothing leaves the platform in this test.
 *
 * A MEMBER is refused the settings page and sees no form.
 */

const RUN = randomUUID().slice(0, 8);
const TENANT = `ng511-tenant-${RUN}`;
const WORKSPACE = `ng511-ws-${RUN}`;
const SLUG = `ng511-${RUN}`;
const ADMIN = `ng511-admin-${RUN}`;
const ADMIN_EMAIL = `ng511-admin-${RUN}@fabrika.test`;
const MEMBER = `ng511-member-${RUN}`;
const MEMBER_EMAIL = `ng511-member-${RUN}@fabrika.test`;
const OPP = `ng511-opp-${RUN}`;
const SEAT = `ng511-seat-${RUN}`;
const SERIES = `ng511-series-${RUN}`;
const PIC = `NG511-PIC-${RUN}`;
const ORG_NAME = 'NG511 Örnek Kurum';
const PROJECT_TITLE = `NG511 Şebeke Esnekliği ${RUN}`;
const SWITCH = 'first_message_send_enabled';

const Q7 = {
  senderOrganization: 'NG511 Danışmanlık Ltd.',
  senderPerson: 'Ayşe Yılmaz, Proje Koordinatörü',
  dataSource: 'Kurumların kamuya açık web sitelerindeki iletişim bilgileri',
  purpose: 'Ortaklık ve proje konsorsiyumu daveti',
  privacyPolicyUrl: 'https://ng511.example/gizlilik',
} as const;

const SHOTS = shotsDir('NG-511-screenshots');

let switchBefore: { existed: boolean; value: unknown } = { existed: false, value: null };

async function rollback() {
  await prisma.outreachStep.deleteMany({ where: { tenantId: TENANT } });
  await prisma.consortiumSeat.deleteMany({ where: { tenantId: TENANT } });
  await prisma.opportunity.deleteMany({ where: { tenantId: TENANT } });
  await prisma.moduleState.deleteMany({ where: { tenantId: TENANT } });
  await prisma.subscription.deleteMany({ where: { tenantId: TENANT } });
  await prisma.membership.deleteMany({ where: { tenantId: TENANT } });
  await prisma.auditEvent.deleteMany({ where: { tenantId: TENANT } });
  await prisma.user.deleteMany({ where: { id: { in: [ADMIN, MEMBER] } } });
  await prisma.workspace.deleteMany({ where: { tenantId: TENANT } });
  await prisma.tenant.deleteMany({ where: { id: TENANT } });
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: PIC } });
}

test.describe.configure({ mode: 'serial' });
test.use({ viewport: { width: 1440, height: 2000 } });

test.beforeAll(async () => {
  // The switch is a shared PlatformSetting row: remember it and put it back in afterAll.
  const row = await prisma.platformSetting.findUnique({ where: { key: SWITCH }, select: { value: true } });
  switchBefore = { existed: row !== null, value: row?.value ?? null };
  await prisma.platformSetting.upsert({
    where: { key: SWITCH },
    create: { key: SWITCH, value: true },
    update: { value: true },
  });

  await rollback();
  await prisma.tenant.create({ data: { id: TENANT, name: SLUG, slug: SLUG, country: 'TR', orgType: 'SME', kind: 'ORGANIZATION' } });
  await prisma.workspace.create({ data: { id: WORKSPACE, tenantId: TENANT, name: SLUG, slug: SLUG } });
  await prisma.user.create({ data: { id: ADMIN, email: ADMIN_EMAIL, name: `${SLUG}-admin`, locale: 'tr' } });
  await prisma.user.create({ data: { id: MEMBER, email: MEMBER_EMAIL, name: `${SLUG}-member`, locale: 'tr' } });
  await prisma.membership.create({ data: { userId: ADMIN, tenantId: TENANT, role: 'TENANT_ADMIN', workspaceIds: [WORKSPACE] } });
  await prisma.membership.create({ data: { userId: MEMBER, tenantId: TENANT, role: 'MEMBER', workspaceIds: [WORKSPACE] } });
  await prisma.subscription.create({ data: { tenantId: TENANT, planId: 'pro', status: 'ACTIVE' } });
  await prisma.moduleState.create({ data: { tenantId: TENANT, moduleId: 'M8', status: 'ON', changedBy: 'ng511-e2e' } });
  await prisma.cordisOrganization.create({ data: { organisationId: PIC, name: ORG_NAME, country: 'DE' } });
  await prisma.opportunity.create({
    data: { id: OPP, tenantId: TENANT, workspaceId: WORKSPACE, title: PROJECT_TITLE, stage: 'G0', status: 'ACTIVE' },
  });
  await prisma.consortiumSeat.create({
    data: { id: SEAT, tenantId: TENANT, opportunityId: OPP, roleKey: 'research', required: true, organizationId: PIC, status: 'INVITED' },
  });
  // Invitation one minute ago: day 1 is due, so the real writer drafts it (no send).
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
  const result = await runOutreachSteps({ now: new Date(), autoSend: false, tenantIds: [TENANT] });
  expect(result.tenantsFailed).toBe(0);
  expect(result.drafted).toBe(1);
});

test.afterAll(async () => {
  await rollback();
  if (switchBefore.existed) {
    await prisma.platformSetting.update({ where: { key: SWITCH }, data: { value: switchBefore.value as never } });
  } else {
    await prisma.platformSetting.deleteMany({ where: { key: SWITCH } });
  }
  await prisma.$disconnect();
});

test('NG-511: admin saves the Q7 parts; the consortium candidate warning goes away and send can be enabled', async ({ page }) => {
  test.setTimeout(180_000);
  await signInAs(page, { id: ADMIN, email: ADMIN_EMAIL, role: 'TENANT_ADMIN', tenantId: TENANT });

  // 1. The settings page starts with all five parts missing.
  await page.goto(`/tr/${SLUG}/ayarlar/ilk-mesaj`);
  await expect(page.getByTestId('first-message-settings-missing')).toBeVisible({ timeout: 30_000 });

  // 2. The admin fills the five fields and saves.
  for (const name of Object.keys(Q7) as (keyof typeof Q7)[]) {
    await page.getByTestId(`first-message-settings-${name}`).fill(Q7[name]);
  }
  const save = page.getByTestId('first-message-settings-save');
  await expectHydrated(save);
  await save.click();
  await expect(page.getByTestId('first-message-settings-saved')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('first-message-settings-complete')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/NG-511-ayar-kaydedildi.png`, fullPage: false });

  // 3. The stored block holds exactly the five parts (server-side truth, not the form).
  const tenant = await prisma.tenant.findUnique({ where: { id: TENANT }, select: { settings: true } });
  const stored = (tenant?.settings as { firstContact?: Record<string, string> } | null)?.firstContact ?? {};
  expect(stored).toEqual(Q7);

  // 4. The consortium candidate screen: the drafted step is there, the warning is gone, the send
  //    button is enabled once a recipient is typed. The button is NOT clicked.
  await page.goto(`/tr/${SLUG}/pipeline/${OPP}/consortium`);
  const card = page.getByTestId('m8-builder-seat-research');
  const drafts = card.getByTestId('seat-outreach-drafts');
  await expect(drafts).toBeVisible({ timeout: 30_000 });
  await expect(drafts.getByTestId('seat-outreach-draft')).toHaveCount(1);
  const sender = drafts.getByTestId('first-message-sender');
  await expect(sender).toBeVisible();
  await expect(drafts.getByTestId('first-message-missing')).toHaveCount(0);

  const send = drafts.getByTestId('first-message-send');
  await expect(send).toBeDisabled(); // no recipient yet
  await drafts.getByTestId('first-message-recipient').fill('alici@ng511.example');
  await expect(send).toBeEnabled();
  await page.screenshot({ path: `${SHOTS}/NG-511-konsorsiyum-gonder-acik.png`, fullPage: false });

  // Nothing was sent: the step is still DRAFTED.
  const steps = await prisma.outreachStep.findMany({ where: { seatId: SEAT }, select: { day: true, status: true }, orderBy: { day: 'asc' } });
  expect(steps[0]).toEqual({ day: 1, status: 'DRAFTED' });
});

test('NG-511: a MEMBER is refused the settings page and sees no form', async ({ page }) => {
  test.setTimeout(120_000);
  await signInAs(page, { id: MEMBER, email: MEMBER_EMAIL, role: 'MEMBER', tenantId: TENANT });

  const response = await page.goto(`/tr/${SLUG}/ayarlar/ilk-mesaj`);
  expect(response?.status()).toBe(403);
  await expect(page.getByTestId('first-message-settings-form')).toHaveCount(0);
  await expect(page.getByTestId('first-message-settings-save')).toHaveCount(0);
});
