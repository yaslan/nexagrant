import { randomUUID } from 'node:crypto';

import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { runOutreachSteps } from '../../src/lib/jobs/tasks/m8-outreach-steps';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';

/**
 * NG-524 fix1 (B-1) on the CONSORTIUM screen — real browser, real DB.
 *
 * The draft is written by the real writer (`runOutreachSteps`). The organisation name and the
 * project title are long Turkish texts, so the mailto link of the draft is above the 2000-character
 * limit. With the send switch OFF the screen must not dead-end: the "too long" hint is shown with
 * its own copy button, and that button puts the subject, a blank line and the body on the clipboard.
 */

const RUN = randomUUID().slice(0, 8);
const TENANT = `ng524f1-tenant-${RUN}`;
const WORKSPACE = `ng524f1-ws-${RUN}`;
const SLUG = `ng524f1-${RUN}`;
const USER = `ng524f1-user-${RUN}`;
const EMAIL = `ng524f1-${RUN}@fabrika.test`;
const OPP = `ng524f1-opp-${RUN}`;
const SEAT = `ng524f1-seat-${RUN}`;
const SERIES = `ng524f1-series-${RUN}`;
const PIC = `NG524F1-PIC-${RUN}`;
// Upper-bound Turkish texts: each letter costs 6 characters once encoded in the mailto link.
const ORG_NAME = `${'Ş'.repeat(80)} ${RUN}`;
const PROJECT_TITLE = `${'Ü'.repeat(150)} ${RUN}`;

const SHOTS = shotsDir('NG-524-fix1-screenshots');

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
test.use({ viewport: { width: 1440, height: 2000 }, permissions: ['clipboard-read', 'clipboard-write'] });

test.beforeAll(async () => {
  const row = await prisma.platformSetting.findUnique({ where: { key: SWITCH }, select: { value: true } });
  switchBefore = { existed: row !== null, value: row?.value === true };
  await rollback();
  // NG-525: the mailto draft (switch off) needs the five Q7 parts; a missing part closes it.
  await prisma.tenant.create({
    data: {
      id: TENANT,
      name: SLUG,
      slug: SLUG,
      country: 'TR',
      orgType: 'SME',
      kind: 'ORGANIZATION',
      settings: {
        firstContact: {
          senderOrganization: 'NG524F1 Gönderen Kurum',
          senderPerson: 'NG524F1 Koordinatör',
          dataSource: 'Kurumların kamuya açık iletişim bilgileri',
          purpose: 'Konsorsiyum daveti',
          privacyPolicyUrl: 'https://example.com/gizlilik',
        },
      } as never,
    },
  });
  await prisma.workspace.create({ data: { id: WORKSPACE, tenantId: TENANT, name: SLUG, slug: SLUG } });
  await prisma.user.create({ data: { id: USER, email: EMAIL, name: SLUG, locale: 'tr' } });
  await prisma.membership.create({ data: { userId: USER, tenantId: TENANT, role: 'TENANT_OWNER', workspaceIds: [WORKSPACE] } });
  await prisma.subscription.create({ data: { tenantId: TENANT, planId: 'pro', status: 'ACTIVE' } });
  await prisma.moduleState.create({ data: { tenantId: TENANT, moduleId: 'M8', status: 'ON', changedBy: 'ng524f1-e2e' } });
  await prisma.cordisOrganization.create({ data: { organisationId: PIC, name: ORG_NAME, country: 'DE' } });
  await prisma.opportunity.create({
    data: { id: OPP, tenantId: TENANT, workspaceId: WORKSPACE, title: PROJECT_TITLE, stage: 'G0', status: 'ACTIVE' },
  });
  await prisma.consortiumSeat.create({
    data: { id: SEAT, tenantId: TENANT, opportunityId: OPP, roleKey: 'research', required: true, organizationId: PIC, status: 'INVITED' },
  });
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
  if (switchBefore.existed) await setSwitch(switchBefore.value);
  else await prisma.platformSetting.deleteMany({ where: { key: SWITCH } });
  await prisma.$disconnect();
});

test('NG-524 fix1 B-1: switch off, draft above the mailto limit → too-long hint with its own copy button; the button copies subject + blank line + body', async ({ page }) => {
  test.setTimeout(180_000);
  await signInAs(page, { id: USER, email: EMAIL, role: 'TENANT_OWNER', tenantId: TENANT });
  await setSwitch(false);
  await page.goto(`/tr/${SLUG}/pipeline/${OPP}/consortium`);

  const card = page.getByTestId('m8-builder-seat-research');
  const drafts = card.getByTestId('seat-outreach-drafts');
  await expect(drafts.getByTestId('seat-outreach-draft')).toHaveCount(1, { timeout: 30_000 });

  // No mailto link (the draft is too long), the hint is shown, and it carries its own copy button.
  await expect(drafts.getByTestId('outreach-mailto')).toHaveCount(0);
  await expect(drafts.locator('a[href^="mailto:"]')).toHaveCount(0);
  const hint = drafts.getByTestId('outreach-mailto-too-long');
  await expect(hint).toBeVisible();
  await expect(hint).toContainText('Metni kopyala');
  await expect(hint).not.toContainText('Yukarıdaki');
  const copy = drafts.getByTestId('outreach-copy');
  await expect(copy).toBeVisible();
  await expect(copy).toHaveText('Metni kopyala');

  // The full text (subject, blank line, body) is what the button puts on the clipboard.
  await copy.click();
  await expect(copy).toHaveText('Kopyalandı');
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  const [subjectLine = '', blank = '', ...rest] = clip.split('\n');
  expect(subjectLine).toContain(PROJECT_TITLE);
  expect(blank).toBe('');
  expect(rest.join('\n')).toContain(`Sayın ${ORG_NAME} ekibi,`);

  await drafts.screenshot({ path: `${SHOTS}/NG-524-fix1-konsorsiyum-cok-uzun.png` });

  // Nothing was sent: the step stays DRAFTED.
  const steps = await prisma.outreachStep.findMany({ where: { seatId: SEAT }, select: { day: true, status: true }, orderBy: { day: 'asc' } });
  expect(steps[0]).toEqual({ day: 1, status: 'DRAFTED' });
});
