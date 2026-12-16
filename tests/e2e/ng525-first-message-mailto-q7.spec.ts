import { randomUUID } from 'node:crypto';

import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { presentIds } from '../helpers/teardown-guard';
import { shotsDir } from './fixtures/shots';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';

/**
 * NG-525 (K-1 = B) on /partners/[pic] — real browser, real DB, switch OFF (the mailto draft).
 *
 * - Q7 complete → the mailto link is there; its decoded body carries the Q7 footer (sender, data source,
 *   purpose, privacy-policy link) and the refusal line.
 * - Q7 incomplete → no mailto link at all; the missing-parts notice and the link to the first-message settings.
 *
 * The switch is a shared PlatformSetting row and the Q7 parts sit on the demo tenant's settings: both are
 * remembered and put back. The fixture partner rows are removed afterwards.
 */

const RUN = randomUUID().slice(0, 8);
const SHOTS = shotsDir('NG-525-screenshots');
const WORKSPACE = 'main';
const TENANT = 'demo-tenant';
const OWNER = {
  userId: `e2e-ng525-owner-${RUN}`,
  email: `ng525-owner-${RUN}@e2e.fabrika.test`,
  role: 'TENANT_OWNER' as const,
  tenantId: TENANT,
};
const PIC = `NG525-PIC-${RUN}`;
const PROJECT = `NG525-PROJ-${RUN}`;
const ORG_NAME = 'NG525 Örnek Üniversitesi';
const SWITCH = 'first_message_send_enabled';
const PRIVACY_URL = 'https://ng525.example/gizlilik';
const REFUSE_TR = 'Bu iletiyi almak istemiyorsanız bu e-postayı yanıtlayarak bildirin.';

const Q7 = {
  senderOrganization: 'NG525 Danışmanlık Ltd.',
  senderPerson: 'Ayşe Yılmaz, Proje Koordinatörü',
  dataSource: 'Kurumların kamuya açık web sitelerindeki iletişim bilgileri',
  purpose: 'Ortaklık ve proje konsorsiyumu daveti',
  privacyPolicyUrl: PRIVACY_URL,
} as const;

let switchBefore: { existed: boolean; value: unknown } = { existed: false, value: null };
let settingsBefore: unknown = null;

async function setSwitch(on: boolean) {
  await prisma.platformSetting.upsert({ where: { key: SWITCH }, create: { key: SWITCH, value: on }, update: { value: on } });
}

async function setQ7(fields: Record<string, string> | null) {
  const base = (settingsBefore ?? {}) as Record<string, unknown>;
  const settings = fields === null ? base : { ...base, firstContact: fields };
  await prisma.tenant.update({ where: { id: TENANT }, data: { settings: settings as never } });
}

async function rollbackRows() {
  await prisma.cordisParticipation.deleteMany({ where: { organisationId: { in: presentIds([PIC]) } } });
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: { in: presentIds([PIC]) } } });
  await prisma.cordisProject.deleteMany({ where: { id: { in: presentIds([PROJECT]) } } });
}

async function openPartner(page: Page) {
  await signInAs(page, { id: OWNER.userId, email: OWNER.email, tenantId: OWNER.tenantId, role: OWNER.role });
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

  await seedIdentity({ ...OWNER, workspaceIds: [] });
  await rollbackRows();
  await prisma.cordisOrganization.create({ data: { organisationId: PIC, name: ORG_NAME, country: 'DE', activityType: 'HES' } });
  await prisma.cordisProject.create({
    data: {
      id: PROJECT,
      acronym: 'NG525',
      title: 'NG525 fixture project',
      framework: 'HORIZON',
      topics: { create: [{ topicCode: 'HORIZON-CL5-2024-D3-01-05', topicTitle: 'Grid flexibility' }] },
    },
  });
  await prisma.cordisParticipation.create({ data: { projectId: PROJECT, organisationId: PIC, role: 'participant' } });

  // Switch OFF: the screen shows the mailto draft, not the app's send.
  await setSwitch(false);
});

test.afterAll(async () => {
  await rollbackRows();
  await prisma.tenant.update({ where: { id: TENANT }, data: { settings: (settingsBefore ?? {}) as never } });
  if (switchBefore.existed) {
    await prisma.platformSetting.update({ where: { key: SWITCH }, data: { value: switchBefore.value as never } });
  } else {
    await prisma.platformSetting.deleteMany({ where: { key: SWITCH } });
  }
  await cleanupIdentity([OWNER.userId]);
  await prisma.$disconnect();
});

test('NG-525: switch off, Q7 complete → mailto href carries the Q7 footer, the privacy link and the refusal line', async ({ page }) => {
  test.setTimeout(180_000);
  await setQ7(Q7);
  const email = await openPartner(page);

  const link = email.getByTestId('outreach-mailto');
  await expect(link).toBeVisible();
  const href = (await link.getAttribute('href')) ?? '';
  expect(href.startsWith('mailto:?subject=')).toBe(true);
  const body = decodeURIComponent(href.split('&body=')[1] ?? '');
  expect(body).toContain(`Gizlilik politikası bağlantısı: ${PRIVACY_URL}`);
  expect(body).toContain('Gönderen kurum: NG525 Danışmanlık Ltd.');
  expect(body).toContain('Kişi verisinin kaynağı: Kurumların kamuya açık web sitelerindeki iletişim bilgileri');
  expect(body).toContain(REFUSE_TR);
  await expect(email.getByTestId('outreach-mailto-closed')).toHaveCount(0);
  await email.screenshot({ path: `${SHOTS}/NG-525-mailto-q7-tam.png` });
});

test('NG-525: switch off, Q7 incomplete (purpose missing) → no mailto link, the missing notice and the settings link', async ({ page }) => {
  test.setTimeout(180_000);
  await setQ7({ ...Q7, purpose: '' });
  const email = await openPartner(page);

  await expect(email.getByTestId('outreach-mailto')).toHaveCount(0);
  await expect(email.locator('a[href^="mailto:"]')).toHaveCount(0);
  const closed = email.getByTestId('outreach-mailto-closed');
  await expect(closed).toBeVisible();
  await expect(email.getByTestId('first-message-missing')).toContainText('İletişimin amacı');
  await expect(email.getByTestId('outreach-mailto-settings-link')).toHaveAttribute('href', /\/ayarlar\/ilk-mesaj$/);
  await email.screenshot({ path: `${SHOTS}/NG-525-mailto-q7-eksik.png` });
});
