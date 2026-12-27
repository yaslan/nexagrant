import { test, expect, type Locator, type Page } from '@playwright/test';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';

/**
 * NG-591 — short-screen measurement of the modals flagged "Sorun olabilir" in NG-586.
 *
 * Measures, for each reachable modal and each viewport (390x600, 768x500, 1440x800), whether any
 * visible button or the dialog box itself lies outside the visible viewport. Results are written to
 * test-artifacts/NG-591-evidence/measure-<MEASURE_TAG>.json (raw numbers; the report quotes them).
 * The assertions here only record the numbers; the verdict is taken from the JSON, not from a pass.
 */

const SHOTS = shotsDir('NG-591-evidence');
const TAG = process.env.MEASURE_TAG ?? 'run';
const PENDING_APPROVAL_ID = 'ng591-e2e-approval';
// The blog editor lives under /admin; the same identity the blog e2e specs use, in the shared demo tenant.
const BLOG_ADMIN = { userId: 'ng591-blog-admin', email: 'ng591-blog-admin@e2e.fabrika.test', tenantId: 'demo-tenant' } as const;
const VIEWPORTS = [
  { width: 390, height: 600 },
  { width: 768, height: 500 },
  { width: 1440, height: 800 },
] as const;

const F = {
  tenantId: 'ng591-e2e-tenant',
  workspaceId: 'ng591-e2e-workspace',
  slug: 'ng591-e2e',
  userId: 'ng591-e2e-user',
  email: 'ng591-e2e@fabrika.test',
  name: 'NG-591 Owner',
  memberId: 'ng591-e2e-member',
  memberEmail: 'ng591-e2e-member@fabrika.test',
  memberName: 'NG591 Member',
} as const;

type Row = {
  modal: string;
  viewport: string;
  dialogTop: number | null;
  dialogBottom: number | null;
  outOfView: string[];
  verdict: 'tasmiyor' | 'tasiyor' | 'bulunamadi';
  note?: string;
};

async function seed() {
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });

  await prisma.tenant.create({
    data: { id: F.tenantId, name: 'NG-591 e2e', slug: F.slug, country: 'TR', kind: 'ORGANIZATION' },
  });
  await prisma.workspace.create({ data: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG-591', slug: F.slug } });
  for (const u of [
    { id: F.userId, email: F.email, name: F.name },
    { id: F.memberId, email: F.memberEmail, name: F.memberName },
  ]) {
    await prisma.user.upsert({
      where: { id: u.id },
      update: { email: u.email, name: u.name },
      create: { id: u.id, email: u.email, name: u.name, locale: 'tr' },
    });
  }
  await prisma.membership.create({
    data: { userId: F.userId, tenantId: F.tenantId, role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
  });
  await prisma.membership.create({
    data: { userId: F.memberId, tenantId: F.tenantId, role: 'PIPELINE_MANAGER', workspaceIds: [F.workspaceId] },
  });
  await prisma.moduleState.create({
    data: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'ng591-e2e' },
  });
  // A pending request raised by the member, so the owner can reject it (the reject modal opens from it).
  await prisma.approvalRequest.create({
    data: {
      id: PENDING_APPROVAL_ID,
      tenantId: F.tenantId,
      workspaceId: F.workspaceId,
      actionType: 'BUDGET_ALLOCATION',
      title: 'NG-591 measurement request',
      payload: {},
      requesterId: F.memberId,
      requiredRole: 'TENANT_OWNER',
      expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    },
  });
}

test.beforeAll(async () => {
  await seed();
  await seedIdentity({ userId: BLOG_ADMIN.userId, email: BLOG_ADMIN.email, role: 'TENANT_OWNER', tenantId: BLOG_ADMIN.tenantId, workspaceIds: [], isPlatformAdmin: true });
});

test.afterAll(async () => {
  await cleanupIdentity([BLOG_ADMIN.userId]);
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.user.deleteMany({ where: { id: { in: [F.userId, F.memberId] } } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });
  await prisma.$disconnect();
});

async function signIn(page: Page) {
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
}

/** Records, for the open dialog, which visible controls lie outside the viewport. */
async function measure(page: Page, modal: string, dialog: Locator) {
  const vp = page.viewportSize() ?? { width: 0, height: 0 };
  const box = await dialog.boundingBox();
  const outOfView = await dialog.locator('button, a, input, textarea, select, [role="button"]').evaluateAll(
    (els, h) =>
      els
        .map((e) => {
          const r = e.getBoundingClientRect();
          const visible = r.width > 0 && r.height > 0;
          const label = ((e as HTMLElement).innerText || e.getAttribute('aria-label') || e.tagName).trim().slice(0, 40);
          return visible && (r.top < 0 || r.bottom > h) ? `${label} [top=${Math.round(r.top)} bottom=${Math.round(r.bottom)}]` : null;
        })
        .filter((s): s is string => s !== null),
    vp.height,
  );
  const clipped = box !== null && (box.y < 0 || box.y + box.height > vp.height);
  const row: Row = {
    modal,
    viewport: `${vp.width}x${vp.height}`,
    dialogTop: box ? Math.round(box.y) : null,
    dialogBottom: box ? Math.round(box.y + box.height) : null,
    outOfView,
    verdict: clipped || outOfView.length > 0 ? 'tasiyor' : 'tasmiyor',
  };
  // Appended per row: a failing test must not lose the rows measured before it (workers hold separate memory).
  const dir = join(process.cwd(), 'test-artifacts', 'NG-591-evidence');
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, `measure-${TAG}.ndjson`), JSON.stringify(row) + '\n');
  await page.screenshot({ path: join(SHOTS, `${TAG}-${modal}-${vp.width}x${vp.height}.png`) });
  // Regression guard: no control or dialog box may leave the visible viewport on these short screens.
  expect(row.outOfView, `${modal} @ ${row.viewport}: controls outside the viewport`).toEqual([]);
  expect(row.verdict, `${modal} @ ${row.viewport}: dialog clipped`).toBe('tasmiyor');
  return row;
}

for (const vp of VIEWPORTS) {
  test.describe(`${vp.width}x${vp.height}`, () => {
    test.use({ viewport: vp });

    test('privacy deletion confirm', async ({ page }) => {
      await signIn(page);
      await page.goto(`/tr/${F.slug}/settings/privacy`);
      const trigger = page.getByRole('button', { name: 'Hesabı Sil İsteği' });
      await expectHydrated(trigger);
      await trigger.click();
      const dialog = page.getByRole('dialog', { name: /Hesabınızı silmek/ });
      await expect(dialog).toBeVisible();
      await measure(page, 'privacy-delete', dialog);
    });

    test('approvals new request', async ({ page }) => {
      await signIn(page);
      await page.goto(`/tr/${F.slug}/approvals`);
      const add = page.getByTestId('approval-new');
      await expectHydrated(add);
      await add.click();
      const submit = page.getByTestId('approval-create-submit');
      await expect(submit).toBeVisible();
      // This modal is a plain div (no role=dialog): its inner box is the max-w-lg panel holding the submit.
      const dialog = page.locator('div.max-w-lg').filter({ has: submit });
      await measure(page, 'approvals-new', dialog);
    });

    test('blog link and image dialogs', async ({ page }) => {
      await page.route('https://images.unsplash.com/**', (route) => route.fulfill({ status: 204 }));
      await signInAs(page, { id: BLOG_ADMIN.userId, email: BLOG_ADMIN.email, tenantId: BLOG_ADMIN.tenantId, role: 'TENANT_OWNER', isPlatformAdmin: true });
      await page.goto('/tr/admin/blog');
      await page.getByTestId('blog-new').click();
      const toolbar = page.getByRole('toolbar', { name: 'Biçimlendirme' });
      await expectHydrated(toolbar.getByRole('button', { name: 'Bağlantı' }));
      await toolbar.getByRole('button', { name: 'Bağlantı' }).click();
      const linkDialog = page.getByRole('dialog', { name: 'Bağlantı ekle' });
      await expect(linkDialog).toBeVisible();
      await measure(page, 'blog-link', linkDialog);
      await page.keyboard.press('Escape');
      await toolbar.getByRole('button', { name: 'Görsel' }).click();
      const imageDialog = page.getByRole('dialog', { name: 'Görsel ekle' });
      await expect(imageDialog).toBeVisible();
      await measure(page, 'blog-image', imageDialog);
    });

    test('approval reject modal', async ({ page }) => {
      await signIn(page);
      await page.goto(`/tr/${F.slug}/approvals`);
      const reject = page.getByTestId(`reject-${PENDING_APPROVAL_ID}`);
      await expectHydrated(reject);
      await reject.click();
      const dialog = page.locator('div.max-w-md').filter({ has: page.locator('textarea') });
      await expect(dialog).toBeVisible();
      await measure(page, 'approvals-reject', dialog);
    });

    test('team member removal alertdialog', async ({ page }) => {
      await signIn(page);
      await page.goto(`/tr/${F.slug}/settings/members`);
      const remove = page.locator(`button[aria-label*="${F.memberName}"]`).first();
      await expectHydrated(remove);
      await remove.click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toBeVisible();
      await measure(page, 'team-remove', dialog);
    });
  });
}
