import { randomUUID } from 'node:crypto';

import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { presentIds } from '../helpers/teardown-guard';
import { expectHydrated } from './fixtures/hydration';
import { shotsDir } from './fixtures/shots';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';
import { INVITE_TENANT, cleanupInviteTenant, seedInviteTenant } from './fixtures/invite-tenant';
import { COOKIE_POLICY_VERSION } from '../../src/lib/cookie-consent';

/**
 * NG-54 Soru 2 (patron 11.12 = A): the first-contact mail's decline link, its confirm page and its
 * result page say "Stop emails from this organisation"; the invitation keeps "Decline this invitation".
 *
 * Real browser, real DB, real SMTP to mailpit. The link is taken from the mail and clicked:
 *   1. TR: first-contact send from /partners/[pic] → mailpit → click the decline link → confirm page
 *      → button → result page, all in Turkish.
 *   2. EN: the same path with the English browser locale (the confirm and result copy is per locale).
 *   3. The invitation mail (POST /api/invitations) still carries the old decline text, and its link opens the
 *      invitation confirm and result pages. This runs on its own seat-unlimited tenant (fixtures/invite-tenant.ts,
 *      NG-545): demo-tenant is at its seat limit and would answer 403 SEAT_LIMIT_REACHED.
 *
 * The switch is a shared PlatformSetting row and the Q7 parts sit on the demo tenant's settings: both are
 * remembered and put back. The rows of these sends are removed afterwards.
 */

const RUN = randomUUID().slice(0, 8);
const SHOTS = shotsDir('NG-535-screenshots');
const WORKSPACE = 'main';
const TENANT = 'demo-tenant';
const OWNER = {
  userId: `e2e-ng54c-owner-${RUN}`,
  email: `ng54c-owner-${RUN}@e2e.fabrika.test`,
  role: 'TENANT_OWNER' as const,
  tenantId: TENANT,
};
const INVITE_OWNER = { userId: `e2e-ng545-owner-${RUN}`, email: `ng545-owner-${RUN}@e2e.fabrika.test` };
const PIC = `NG54C-PIC-${RUN}`;
const PROJECT = `NG54C-PROJ-${RUN}`;
const ORG_NAME = 'NG54C Örnek Üniversitesi';
const RECIPIENT_TR = `ng54c-tr-${RUN}@alici.example`;
const RECIPIENT_EN = `ng54c-en-${RUN}@alici.example`;
const INVITEE = `ng54c-inv-${RUN}@alici.example`;
const SWITCH = 'first_message_send_enabled';
const MAILPIT = process.env.E2E_MAILPIT_URL ?? 'http://localhost:8025';

const Q7 = {
  senderOrganization: 'NG54C Danışmanlık Ltd.',
  senderPerson: 'Ayşe Yılmaz, Proje Koordinatörü',
  dataSource: 'Kurumların kamuya açık web sitelerindeki iletişim bilgileri',
  purpose: 'Ortaklık ve proje konsorsiyumu daveti',
  privacyPolicyUrl: 'https://ng54c.example/gizlilik',
} as const;

const TR_STOP_ORG = 'Bu kurumdan e-posta almak istemiyorum';
const EN_STOP_ORG = 'Stop emails from this organisation';
const TR_DECLINE_INVITE = 'Bu daveti reddediyorum';
const EN_DECLINE_INVITE = 'Decline this invitation';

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

/** The newest mail to `address`, with its HTML and text parts, read from mailpit's API. */
async function mailTo(address: string): Promise<{ id: string; html: string; text: string }> {
  let id = '';
  await expect
    .poll(
      async () => {
        const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${address}`)}`);
        const found = (await res.json()) as { messages?: { ID: string }[] };
        id = found.messages?.[0]?.ID ?? '';
        return id;
      },
      { timeout: 30_000 },
    )
    .not.toBe('');
  const msg = (await (await fetch(`${MAILPIT}/api/v1/message/${id}`)).json()) as { HTML?: string; Text?: string };
  return { id, html: msg.HTML ?? '', text: msg.Text ?? '' };
}

/** Sends a first-contact mail from the partner page (the NG-512 path) and waits until it is in mailpit. */
async function sendFirstContact(page: Page, recipient: string) {
  await setSwitch(true);
  await prisma.tenant.update({
    where: { id: TENANT },
    data: { settings: { ...((settingsBefore ?? {}) as Record<string, unknown>), firstContact: Q7 } },
  });
  const email = await openPartner(page);
  const sender = email.getByTestId('first-message-sender');
  await expect(sender).toBeVisible();
  const send = sender.getByTestId('first-message-send');
  await sender.getByTestId('first-message-recipient').fill(recipient);
  await expectHydrated(send);
  await expect(send).toBeEnabled();
  await send.click();
  await expect(sender.getByTestId('first-message-sent')).toBeVisible({ timeout: 30_000 });
}

/**
 * The decline link of a mail, clicked as a user would: the mail's HTML is shown on a blank page and the
 * link is clicked there, so the browser follows the real href (the GET of the opt-out route redirects to
 * the confirmation page in the browser's language).
 */
async function clickDeclineFromMail(page: Page, html: string, label: string, shot: string) {
  await page.setContent(html);
  await page.screenshot({ path: shot, fullPage: true });
  await page.getByRole('link', { name: label, exact: true }).first().click();
  await page.waitForURL(/\/email-opt-out\?t=/, { timeout: 30_000 });
}

test.describe.configure({ mode: 'serial' });
test.use({ viewport: { width: 1440, height: 1000 } });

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
      acronym: 'NG54C',
      title: 'NG54C fixture project',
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
  await prisma.invitation.deleteMany({ where: { tenantId: TENANT, email: INVITEE } });
  await prisma.tenant.update({ where: { id: TENANT }, data: { settings: (settingsBefore ?? {}) as never } });
  if (switchBefore.existed) {
    await prisma.platformSetting.update({ where: { key: SWITCH }, data: { value: switchBefore.value as never } });
  } else {
    await prisma.platformSetting.deleteMany({ where: { key: SWITCH } });
  }
  await cleanupIdentity([OWNER.userId]);
  await prisma.$disconnect();
});

test.describe('TR', () => {
  test.use({ locale: 'tr-TR' });

  test('first-contact mail says "Bu kurumdan e-posta almak istemiyorum"; click → confirm → result in Turkish', async ({ page }) => {
    test.setTimeout(180_000);
    test.skip(process.env.E2E_WEB_SERVER === 'start', 'the send needs a non-loopback app URL under `start`');
    await sendFirstContact(page, RECIPIENT_TR);

    const mail = await mailTo(RECIPIENT_TR);
    expect(mail.text).toContain(`${TR_STOP_ORG} / ${EN_STOP_ORG}:`);
    expect(mail.text).not.toContain(TR_DECLINE_INVITE);
    expect(mail.html).toContain(`>${TR_STOP_ORG}<`);

    // A fresh page: the click is on the mail, not on the sender form.
    const mailPage = await page.context().newPage();
    await clickDeclineFromMail(mailPage, mail.html, TR_STOP_ORG, `${SHOTS}/01-posta-tr.png`);
    await expect(mailPage).toHaveURL(/\/tr\/email-opt-out\?t=/);
    const confirm = mailPage.getByTestId('email-opt-out');
    await expect(confirm.getByRole('heading', { level: 1 })).toHaveText('Bu kurumdan gelecek e-postaları durdurun');
    await expect(confirm).toContainText('Bu kurum size bir daha e-posta gönderemez. Diğer kurumlar bundan etkilenmez. Platformdaki hiçbir kurumdan e-posta almak istemiyorsanız, size gelen e-postadaki “Bir daha e-posta almak istemiyorum” bağlantısını kullanın.');
    await confirm.screenshot({ path: `${SHOTS}/02-onay-tr.png` });

    await mailPage.getByTestId('email-opt-out-confirm').click();
    await expect(mailPage).toHaveURL(/status=done&k=decline&t=/);
    const done = mailPage.getByTestId('email-opt-out');
    await expect(done.getByRole('heading', { level: 1 })).toHaveText('Kaydedildi');
    await expect(done).toContainText('Bu kurum size bir daha e-posta gönderemez.');
    await done.screenshot({ path: `${SHOTS}/03-sonuc-tr.png` });
    await mailPage.close();
  });
});

test.describe('EN', () => {
  test.use({ locale: 'en-US' });

  test('first-contact mail says "Stop emails from this organisation"; click → confirm → result in English', async ({ page }) => {
    test.setTimeout(180_000);
    test.skip(process.env.E2E_WEB_SERVER === 'start', 'the send needs a non-loopback app URL under `start`');
    await sendFirstContact(page, RECIPIENT_EN);

    const mail = await mailTo(RECIPIENT_EN);
    expect(mail.text).toContain(`${TR_STOP_ORG} / ${EN_STOP_ORG}:`);
    expect(mail.html).toContain(`>${EN_STOP_ORG}<`);

    const mailPage = await page.context().newPage();
    await clickDeclineFromMail(mailPage, mail.html, EN_STOP_ORG, `${SHOTS}/04-posta-en.png`);
    await expect(mailPage).toHaveURL(/\/en\/email-opt-out\?t=/);
    const confirm = mailPage.getByTestId('email-opt-out');
    await expect(confirm.getByRole('heading', { level: 1 })).toHaveText('Stop emails from this organisation');
    await expect(confirm).toContainText('This organisation will not email you again. Other organisations are not affected. To stop emails from every organisation on the platform, use the “Stop emailing me” link in the email you received.');
    await confirm.screenshot({ path: `${SHOTS}/05-onay-en.png` });

    await mailPage.getByTestId('email-opt-out-confirm').click();
    await expect(mailPage).toHaveURL(/status=done&k=decline&t=/);
    const done = mailPage.getByTestId('email-opt-out');
    await expect(done.getByRole('heading', { level: 1 })).toHaveText('Saved');
    await expect(done).toContainText('This organisation will not email you again.');
    await done.screenshot({ path: `${SHOTS}/06-sonuc-en.png` });
    await mailPage.close();
  });
});

test.describe('invitation keeps the old copy', () => {
  test.use({ locale: 'tr-TR' });

  // NG-545: the invitation runs on its own seat-unlimited tenant (fixtures/invite-tenant.ts). demo-tenant is at
  // its seat limit, so POST /api/invitations answered 403 SEAT_LIMIT_REACHED and this block was skipped (NG-535).
  test.beforeAll(async () => {
    await seedInviteTenant(INVITE_OWNER);
  });
  test.afterAll(async () => {
    await cleanupInviteTenant(INVITE_OWNER);
  });

  test('the invitation mail says "Bu daveti reddediyorum"; its link opens the invitation confirm and result pages', async ({ page }) => {
    test.setTimeout(180_000);
    await signInAs(page, { id: INVITE_OWNER.userId, email: INVITE_OWNER.email, tenantId: INVITE_TENANT, role: 'TENANT_OWNER' });
    const res = await page.request.post('/api/invitations', { data: { email: INVITEE, role: 'MEMBER' } });
    expect(res.ok(), `POST /api/invitations ${res.status()}: ${await res.text()}`).toBe(true);

    const mail = await mailTo(INVITEE);
    expect(mail.text).toContain(`${TR_DECLINE_INVITE} / ${EN_DECLINE_INVITE}:`);
    expect(mail.text).not.toContain(TR_STOP_ORG);
    expect(mail.html).toContain(`>${TR_DECLINE_INVITE}<`);
    expect(mail.html).not.toContain(`>${EN_STOP_ORG}<`);

    const mailPage = await page.context().newPage();
    // The cookie banner is a modal over the confirm page; answer it (necessary only) before the click, as the other specs do.
    // try/catch: the same script also runs on the about:blank page that setContent uses (no storage there).
    await mailPage.addInitScript((v: string) => { try { window.localStorage.setItem('fabrika_cookie_consent', v); } catch { /* opaque origin */ } }, JSON.stringify({
      necessary: true, analytics: false, marketing: false, accepted: true, level: 'necessary',
      time: new Date(Date.now() - 60_000).toISOString(), version: COOKIE_POLICY_VERSION,
    }));
    await clickDeclineFromMail(mailPage, mail.html, TR_DECLINE_INVITE, `${SHOTS}/07-davet-posta.png`);
    await expect(mailPage).toHaveURL(/\/tr\/email-opt-out\?t=/);
    const confirm = mailPage.getByTestId('email-opt-out');
    await expect(confirm.getByRole('heading', { level: 1 })).toHaveText('Bu kurumun davetini reddedin');
    await expect(confirm).toContainText('Bu kurum size bir daha e-posta gönderemez. Başka kurumların davetleri bundan etkilenmez.');
    await confirm.screenshot({ path: `${SHOTS}/08-davet-onay.png` });

    await mailPage.getByTestId('email-opt-out-confirm').click();
    await expect(mailPage).toHaveURL(/status=done&k=decline&t=/);
    const done = mailPage.getByTestId('email-opt-out');
    await expect(done.getByRole('heading', { level: 1 })).toHaveText('Ret kaydedildi');
    await done.screenshot({ path: `${SHOTS}/09-davet-sonuc.png` });
    await mailPage.close();
  });
});
