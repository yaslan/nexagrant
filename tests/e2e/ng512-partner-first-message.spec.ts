import { randomUUID } from 'node:crypto';

import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { presentIds } from '../helpers/teardown-guard';
import { expectHydrated } from './fixtures/hydration';
import { shotsDir } from './fixtures/shots';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';

/**
 * NG-512 (decision K-591294 = A) on /partners/[pic] (PartnerOutreach) — real browser, real DB, real SMTP.
 *
 *   1. Switch `first_message_send_enabled` OFF: the e-mail template has a mailto link whose subject and
 *      body are exactly the draft on screen (empty recipient); the app's send form is not there.
 *   2. Switch ON with the five lawyer Q7 parts saved: no mailto link; the owner types a recipient, clicks
 *      "Onayla ve gönder", and the message reaches mailpit with the List-Unsubscribe headers.
 *
 * The switch is a shared PlatformSetting row and the Q7 parts sit on the demo tenant's settings: both are
 * remembered and put back. The FirstContact/audit rows of the send are removed afterwards.
 */

const RUN = randomUUID().slice(0, 8);
const SHOTS = shotsDir('NG-512-screenshots');
const WORKSPACE = 'main';
const TENANT = 'demo-tenant';
const OWNER = {
  userId: `e2e-ng512-owner-${RUN}`,
  email: `ng512-owner-${RUN}@e2e.fabrika.test`,
  role: 'TENANT_OWNER' as const,
  tenantId: TENANT,
};
const PIC = `NG512-PIC-${RUN}`;
const PROJECT = `NG512-PROJ-${RUN}`;
const ORG_NAME = 'NG512 Örnek Üniversitesi';
const RECIPIENT = `ng512-${RUN}@alici.example`;
const SWITCH = 'first_message_send_enabled';
const MAILPIT = process.env.E2E_MAILPIT_URL ?? 'http://localhost:8025';

const Q7 = {
  senderOrganization: 'NG512 Danışmanlık Ltd.',
  senderPerson: 'Ayşe Yılmaz, Proje Koordinatörü',
  dataSource: 'Kurumların kamuya açık web sitelerindeki iletişim bilgileri',
  purpose: 'Ortaklık ve proje konsorsiyumu daveti',
  privacyPolicyUrl: 'https://ng512.example/gizlilik',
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

async function openPartner(page: Page) {
  await signInAs(page, { id: OWNER.userId, email: OWNER.email, tenantId: OWNER.tenantId, role: OWNER.role });
  const url = `/tr/${WORKSPACE}/partners/${PIC}`;
  await page.goto(url);
  await page.waitForURL(`**${url}`, { timeout: 30_000 });
  const email = page.getByTestId('partner-outreach-email');
  await expect(email).toBeVisible({ timeout: 30_000 });
  await email.locator('input').nth(1).fill('HORIZON-CL5-2025-D3-01');
  await email.locator('input').nth(2).fill('Şebeke Esnekliği İkizi');
  await expect(page.getByTestId('outreach-body')).toHaveValue(/Şebeke Esnekliği İkizi/);
  return email;
}

test.describe.configure({ mode: 'serial' });
test.use({ viewport: { width: 1440, height: 2000 } });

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
      acronym: 'NG512',
      title: 'NG512 fixture project',
      framework: 'HORIZON',
      topics: { create: [{ topicCode: 'HORIZON-CL5-2024-D3-01-05', topicTitle: 'Grid flexibility' }] },
    },
  });
  await prisma.cordisParticipation.create({ data: { projectId: PROJECT, organisationId: PIC, role: 'participant' } });
});

test.afterAll(async () => {
  await rollbackRows();
  await prisma.firstContact.deleteMany({ where: { tenantId: TENANT, createdAt: { gte: startedAt } } });
  await prisma.auditEvent.deleteMany({ where: { tenantId: TENANT, actorId: OWNER.userId } });
  await prisma.tenant.update({ where: { id: TENANT }, data: { settings: (settingsBefore ?? {}) as never } });
  if (switchBefore.existed) {
    await prisma.platformSetting.update({ where: { key: SWITCH }, data: { value: switchBefore.value as never } });
  } else {
    await prisma.platformSetting.deleteMany({ where: { key: SWITCH } });
  }
  await cleanupIdentity([OWNER.userId]);
  await prisma.$disconnect();
});

test('NG-512: switch off → the draft opens in the mail program (mailto from the same text), no send form', async ({ page }) => {
  test.setTimeout(180_000);
  await setSwitch(false);
  // NG-525: a mailto draft is closed while a Q7 part is missing, so the Q7 parts are saved first.
  await prisma.tenant.update({
    where: { id: TENANT },
    data: { settings: { ...((settingsBefore ?? {}) as Record<string, unknown>), firstContact: Q7 } },
  });
  const email = await openPartner(page);

  const mailto = email.getByTestId('outreach-mailto');
  await expect(mailto).toBeVisible();
  await expect(mailto).toHaveText('E-posta programında aç');
  await expect(page.getByTestId('first-message-sender')).toHaveCount(0);
  await expect(page.getByTestId('first-message-send')).toHaveCount(0);

  const subject = await page.getByTestId('outreach-subject').inputValue();
  const body = await page.getByTestId('outreach-body').inputValue();
  // The mailto body is the screen's draft plus the Q7 footer and the refusal line (NG-525).
  const href = (await mailto.getAttribute('href')) ?? '';
  expect(href.startsWith('mailto:?subject=')).toBe(true);
  expect(href).toContain(`subject=${encodeURIComponent(subject)}`);
  const decodedBody = new URL(href).searchParams.get('body') ?? '';
  const normalize = (s: string) => s.replace(/\r\n/g, '\n');
  expect(normalize(decodedBody).startsWith(normalize(body))).toBe(true);
  expect(decodedBody).toContain(Q7.privacyPolicyUrl);
  expect(decodedBody).toContain(Q7.senderOrganization);
  expect(body).toContain(ORG_NAME);
  expect(href).toContain('%C5%9Eebeke'); // "Ş" as UTF-8
  await email.screenshot({ path: `${SHOTS}/NG-512-partner-anahtar-kapali.png` });
});

test('NG-512: switch on → only the app send; approve and send reaches mailpit with List-Unsubscribe', async ({ page }) => {
  test.setTimeout(180_000);
  // A production server (`E2E_WEB_SERVER=start`) refuses a loopback app URL, so it cannot build the
  // opt-out link and answers `not-configured` by design (playwright.config.ts NEXT_PUBLIC_APP_URL).
  test.skip(process.env.E2E_WEB_SERVER === 'start', 'the send needs a non-loopback app URL under `start`');

  await setSwitch(true);
  await prisma.tenant.update({
    where: { id: TENANT },
    data: { settings: { ...((settingsBefore ?? {}) as Record<string, unknown>), firstContact: Q7 } },
  });
  const email = await openPartner(page);

  const sender = email.getByTestId('first-message-sender');
  await expect(sender).toBeVisible();
  await expect(email.getByTestId('outreach-mailto')).toHaveCount(0);
  await expect(email.locator('a[href^="mailto:"]')).toHaveCount(0);
  await expect(sender.getByTestId('first-message-missing')).toHaveCount(0);

  const subject = await page.getByTestId('outreach-subject').inputValue();
  const send = sender.getByTestId('first-message-send');
  await expect(send).toBeDisabled();
  await sender.getByTestId('first-message-recipient').fill(RECIPIENT);
  await expectHydrated(send);
  await expect(send).toBeEnabled();
  await email.screenshot({ path: `${SHOTS}/NG-512-partner-anahtar-acik.png` });
  await send.click();
  await expect(sender.getByTestId('first-message-sent')).toBeVisible({ timeout: 30_000 });
  await expect(sender.getByTestId('first-message-error')).toHaveCount(0);

  // The message is in mailpit, to the typed address, with the draft subject and the opt-out headers.
  let id = '';
  await expect
    .poll(
      async () => {
        const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${RECIPIENT}`)}`);
        const found = (await res.json()) as { messages?: { ID: string }[] };
        id = found.messages?.[0]?.ID ?? '';
        return id;
      },
      { timeout: 30_000 },
    )
    .not.toBe('');
  const msg = (await (await fetch(`${MAILPIT}/api/v1/message/${id}`)).json()) as { Subject?: string; Text?: string };
  expect(msg.Subject).toBe(subject);
  expect(msg.Text ?? '').toContain(ORG_NAME);
  expect(msg.Text ?? '').toContain(Q7.privacyPolicyUrl);
  const headers = (await (await fetch(`${MAILPIT}/api/v1/message/${id}/headers`)).json()) as Record<string, string[]>;
  expect(headers['List-Unsubscribe']?.[0] ?? '').toMatch(/^<https?:\/\/[^>]+\/api\/email\/opt-out\?t=[^>]+>$/);
  expect(headers['List-Unsubscribe-Post']?.[0]).toBe('List-Unsubscribe=One-Click');
  await email.screenshot({ path: `${SHOTS}/NG-512-partner-gonderildi.png` });
});
