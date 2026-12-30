import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { getWorkspaceRoute } from '../../src/lib/routes';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';
import tr from '../../messages/tr.json';
import en from '../../messages/en.json';

/**
 * NG-666 — the module gate on the concept note and internal approval writes, by real clicks.
 *
 *  - M5 closed, a role without `manage_modules`: the call page explains why there is no button and
 *    whom to ask, and offers no Modules link (NG-658 / NG-631 left this screen unproven);
 *  - modules open: the concept note and the participation decision are saved as before;
 *  - the module goes off while the page is open: the save is refused, the user is told, and the
 *    stored row does not change.
 *
 * FIXTURE rows (no screen here writes them): the Pro subscription, the ModuleState rows, the call,
 * the opportunity and the concept note. Frames go to the folder named by E2E_SHOTS_ROOT.
 */

const SHOTS = shotsDir('NG-666');
const TENANT = 'ng666-e2e-tenant';
const WORKSPACE = 'ng666-e2e-workspace';
const SLUG = 'ng666-e2e';
const OPP = 'ng666-e2e-opp';
const NOTE = 'ng666-e2e-note';
const PROGRAMME = 'E2E-NG666';
const CALL = 'E2E-NG666-2027-01';
const TOPIC = 'E2E-NG666-2027-01-CALL-01';
const OWNER = { id: 'ng666-e2e-owner', email: 'ng666-owner@fabrika.test', name: 'NG-666 Sahibi', role: 'TENANT_OWNER' as const };
const MEMBER = { id: 'ng666-e2e-member', email: 'ng666-member@fabrika.test', name: 'NG-666 Üyesi', role: 'MEMBER' as const };

const SIZES = [
  { name: '1440', width: 1440, height: 900 },
  { name: '360', width: 360, height: 780 },
] as const;

const signIn = (page: Page, user: typeof OWNER | typeof MEMBER) => signInAs(page, { ...user, tenantId: TENANT });

async function setModule(moduleId: 'M2' | 'M5', status: 'ON' | 'OFF') {
  await prisma.moduleState.update({ where: { tenantId_moduleId: { tenantId: TENANT, moduleId } }, data: { status } });
}

const noteRow = () => prisma.conceptNote.findUniqueOrThrow({ where: { id: NOTE } });
const approvalRow = () => prisma.internalApproval.findFirst({ where: { opportunityId: OPP } });

async function rollback() {
  const tenantId = TENANT;
  await prisma.conceptNote.deleteMany({ where: { tenantId } });
  await prisma.internalApproval.deleteMany({ where: { tenantId } });
  await prisma.auditEvent.deleteMany({ where: { tenantId } });
  await prisma.opportunity.deleteMany({ where: { tenantId } });
  await prisma.topic.deleteMany({ where: { identifier: TOPIC } });
  await prisma.call.deleteMany({ where: { callIdentifier: CALL } });
  await prisma.programme.deleteMany({ where: { id: PROGRAMME } });
  await prisma.subscription.deleteMany({ where: { tenantId } });
  await prisma.moduleState.deleteMany({ where: { tenantId } });
  await prisma.membership.deleteMany({ where: { tenantId } });
  await prisma.user.deleteMany({ where: { id: { in: [OWNER.id, MEMBER.id] } } });
  await prisma.workspace.deleteMany({ where: { tenantId } });
  await prisma.tenant.deleteMany({ where: { id: tenantId } });
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  await rollback();
  await prisma.tenant.create({ data: { id: TENANT, name: 'NG-666 E2E', slug: TENANT, country: 'TR', orgType: 'SME' } });
  await prisma.workspace.create({ data: { id: WORKSPACE, tenantId: TENANT, name: 'NG-666 E2E', slug: SLUG } });
  for (const { id, email, name, role } of [OWNER, MEMBER]) {
    await prisma.user.create({ data: { id, email, name, locale: 'tr' } });
    await prisma.membership.create({ data: { userId: id, tenantId: TENANT, role, workspaceIds: [WORKSPACE] } });
  }
  await prisma.subscription.create({ data: { tenantId: TENANT, planId: 'pro', status: 'ACTIVE' } });
  await prisma.moduleState.createMany({
    data: ['M2', 'M5'].map((moduleId) => ({ tenantId: TENANT, moduleId, status: 'ON' as const, changedBy: 'ng666-e2e' })),
  });
  await prisma.programme.create({ data: { id: PROGRAMME, name: 'NG-666 E2E programme', sourceKey: 'sedia' } });
  const call = await prisma.call.create({
    data: { programmeId: PROGRAMME, callIdentifier: CALL, title: 'NG-666 fixture', currency: 'EUR' },
  });
  await prisma.topic.create({
    data: {
      identifier: TOPIC,
      callId: call.id,
      title: 'E2E NG-666: kıyı kentlerinde döngüsel su',
      status: 'OPEN',
      deadlines: [{ stage: 1, at: '2099-02-10T16:00:00.000Z', tz: 'Europe/Brussels' }],
      nextDeadlineAt: new Date('2099-02-10T16:00:00.000Z'),
    },
  });
  await prisma.opportunity.create({
    data: { id: OPP, tenantId: TENANT, workspaceId: WORKSPACE, title: 'NG-666 fırsatı', stage: 'G0' },
  });
  await prisma.conceptNote.create({
    data: {
      id: NOTE,
      tenantId: TENANT,
      opportunityId: OPP,
      // No such template: the editor falls back to its default sections.
      templateId: 'e2e-no-template',
      content: { excellence: '<p>Önceki metin</p>' },
      createdBy: OWNER.id,
    },
  });
});

test.afterAll(async () => {
  await rollback();
  await prisma.$disconnect();
});

for (const { locale, messages } of [
  { locale: 'tr', messages: tr },
  { locale: 'en', messages: en },
]) {
  test(`${locale}: M5 closed, a role without manage_modules reads the reason and gets no Modules link`, async ({ page }) => {
    await setModule('M5', 'OFF');
    await signIn(page, MEMBER);
    for (const size of SIZES) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.goto(getWorkspaceRoute('callDetail', locale, SLUG, encodeURIComponent(TOPIC)));
      await expect(page.getByText(messages.callDetails.moduleOffNote)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText(messages.callDetails.moduleOffAskAdmin)).toBeVisible();
      await expect(page.getByRole('link', { name: messages.callDetails.moduleOffOpenSettings })).toHaveCount(0);
      // Nowhere on the page, the menu included: this role cannot use that screen.
      await expect(page.locator(`a[href="${getWorkspaceRoute('settingsModules', locale, SLUG)}"]`)).toHaveCount(0);
      await expect(page.getByRole('button', { name: messages.callDetails.addButton, exact: true })).toHaveCount(0);
      await page.screenshot({ path: `${SHOTS}/${locale}-${size.name}-m5-closed-member.png`, fullPage: true });
    }
  });
}

test('concept note: saved while M2 is open, refused with a message once it is closed', async ({ page }) => {
  await setModule('M2', 'ON');
  await signIn(page, OWNER);
  await page.goto(`/tr/${SLUG}/concept-notes/${NOTE}`);
  const editor = page.locator('.ProseMirror');
  await expect(editor).toHaveText('Önceki metin', { timeout: 30_000 });
  const save = page.getByRole('button', { name: 'Kaydet', exact: true });
  await expectHydrated(save);

  await editor.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('Modül açıkken yazıldı');
  await save.click();
  await expect
    .poll(async () => (await noteRow()).content)
    .toMatchObject({ excellence: '<p>Modül açıkken yazıldı</p>' });
  await page.screenshot({ path: `${SHOTS}/tr-1440-concept-note-m2-open-saved.png`, fullPage: true });

  await setModule('M2', 'OFF');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('Modül kapalıyken yazıldı');
  // The editor tells the user in a browser dialog; it is read and closed here.
  const said: string[] = [];
  page.once('dialog', async (dialog) => {
    said.push(dialog.message());
    await dialog.accept();
  });
  await save.click();
  await expect.poll(() => said, { timeout: 30_000 }).toEqual([tr.Common.moduleUnavailable]);
  expect((await noteRow()).content).toMatchObject({ excellence: '<p>Modül açıkken yazıldı</p>' });
  await page.screenshot({ path: `${SHOTS}/tr-1440-concept-note-m2-closed-refused.png`, fullPage: true });
});

test('participation decision: saved while M5 is open, refused with a message once it is closed', async ({ page }) => {
  await setModule('M5', 'ON');
  await signIn(page, OWNER);
  await page.goto(`/tr/${SLUG}/pipeline/${OPP}/gates/G0`);
  await expectHydrated(page.getByTestId('gate-checklist'));

  await page.getByTestId('gate-input-participation-approved').check();
  await page.getByTestId('gate-input-participation-ref').fill('KRL-NG666-01');
  await page.getByTestId('gate-input-participation-save').click();
  await expect(page.getByRole('status')).toContainText('Kaydedildi', { timeout: 30_000 });
  expect(await approvalRow()).toMatchObject({ councilDecisionRef: 'KRL-NG666-01' });
  expect((await approvalRow())?.approvedAt).not.toBeNull();
  // The save and the page refresh share one transition: the button stays disabled until the refresh
  // has rendered. Wait for that before M5 goes off, or the refresh lands on the closed module's gate.
  await expect(page.getByTestId('gate-input-participation-save')).toBeEnabled({ timeout: 30_000 });
  await page.screenshot({ path: `${SHOTS}/tr-1440-internal-approval-m5-open-saved.png`, fullPage: true });

  await setModule('M5', 'OFF');
  await page.getByTestId('gate-input-participation-ref').fill('KRL-NG666-02');
  await page.getByTestId('gate-input-participation-save').click();
  const form = page.getByRole('form', { name: tr.GateScreen.input.participationForm });
  await expect(form.getByRole('alert')).toBeVisible({ timeout: 30_000 });
  expect(await approvalRow()).toMatchObject({ councilDecisionRef: 'KRL-NG666-01' });
  await page.screenshot({ path: `${SHOTS}/tr-1440-internal-approval-m5-closed-refused.png`, fullPage: true });
});
