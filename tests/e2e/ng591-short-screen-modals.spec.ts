import { test, expect, type Locator, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { prisma } from '../../src/lib/db';
import { evidenceTenant } from './fixtures/evidence-tenant';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';

/**
 * NG-591 — short-screen check of the modals flagged "Sorun olabilir" in NG-586, and of the evidence upload
 * modal that was found to clip at 768×500 (B-1).
 *
 * For each modal and viewport (390×600, 768×500, 1440×800) the test fails when:
 * - the expected action button is not visible, or is not the control the user would press (elementFromPoint),
 * - the action button or the inner box lies outside the viewport, horizontally or vertically,
 * - any other control in the box lies outside the viewport. Controls inside a body that scrolls on its own
 *   are exempt: they are reached by scrolling, and the footer with the action button is not.
 * A clickable action is also pressed in trial mode, so a clipped or covered button fails here too.
 *
 * Each measurement is written to <E2E_SHOTS_ROOT or test-artifacts>/NG-591-evidence/measure-<MEASURE_TAG>-<modal>-<WxH>.json
 * (one file per modal and viewport, overwritten on every run, so nothing grows across runs).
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
const REFUSED_FILE = 'ng591-not-evidence.txt';

// NG-651 — the longest lists the two modals can show, measured on the real state machine and catalogue.
// Cascade: M1 is required by M4, M7, M8, M9; through them by M10, M11, M14. Switching M1 off lists all seven.
const CASCADE_TENANT = { id: 'ng651-cascade-tenant', name: 'NG-651 cascade', slug: 'ng651-cascade' } as const;
const CASCADE_TARGET = 'M1';
const CASCADE_LIST = ['M4', 'M7', 'M8', 'M9', 'M10', 'M11', 'M14'] as const;
// Demo checkout (NG-651, NG-662): a plan and a lifetime licence replace each other in the cart (CartContext.tsx:168),
// so the four lines below are a deliberately built upper bound, not a cart a visitor can reach by adding items.
// Catalogue: src/lib/billing/catalog.ts.
const DEMO_CART = [
  { sku: 'plan-basic', type: 'plan', name: 'Basic', billingCycle: 'monthly', quantity: 1 },
  { sku: 'plan-pro', type: 'plan', name: 'Pro', billingCycle: 'monthly', quantity: 1 },
  { sku: 'plan-ultra', type: 'plan', name: 'Ultra', billingCycle: 'monthly', quantity: 1 },
  { sku: 'lifetime-ultra', type: 'lifetime', name: 'Ultra Lifetime', billingCycle: 'one-time', quantity: 1 },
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

const evidence = evidenceTenant('ng591');

type Row = {
  modal: string;
  viewport: string;
  box: { top: number; bottom: number } | null;
  submit: { top: number; bottom: number; left: number; right: number } | null;
  submitIsHit: boolean;
  outOfView: string[];
  verdict: 'tasmiyor' | 'tasiyor';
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

// NG-651: a tenant with the target and its whole dependent chain switched on, for the admin cascade modal.
async function seedCascade() {
  await prisma.moduleState.deleteMany({ where: { tenantId: CASCADE_TENANT.id } });
  await prisma.tenant.deleteMany({ where: { id: CASCADE_TENANT.id } });
  await prisma.tenant.create({
    data: { id: CASCADE_TENANT.id, name: CASCADE_TENANT.name, slug: CASCADE_TENANT.slug, country: 'TR', kind: 'ORGANIZATION' },
  });
  for (const moduleId of [CASCADE_TARGET, ...CASCADE_LIST]) {
    await prisma.moduleState.create({ data: { tenantId: CASCADE_TENANT.id, moduleId, status: 'ON', changedBy: 'ng651-e2e' } });
  }
}

test.beforeAll(async () => {
  await seed();
  await seedCascade();
  await seedIdentity({ userId: BLOG_ADMIN.userId, email: BLOG_ADMIN.email, role: 'TENANT_OWNER', tenantId: BLOG_ADMIN.tenantId, workspaceIds: [], isPlatformAdmin: true });
});

test.afterAll(async () => {
  await cleanupIdentity([BLOG_ADMIN.userId]);
  await prisma.moduleState.deleteMany({ where: { tenantId: CASCADE_TENANT.id } });
  await prisma.tenant.deleteMany({ where: { id: CASCADE_TENANT.id } });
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

type Rect = { x: number; y: number; width: number; height: number };

function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

/**
 * The whole box of `target` must be on screen AND inside every ancestor that clips its overflow (a scroll body,
 * overflow-hidden box). toBeVisible alone does not see clipping, so the visible part is intersected with each clip.
 * The test does not scroll: a message the user has to scroll to reach is a failure.
 */
async function expectFullyInView(page: Page, target: Locator, label: string) {
  const box = await target.boundingBox();
  expect(box, `${label}: has a box`).not.toBeNull();
  const vp = page.viewportSize() ?? { width: 0, height: 0 };
  const full = box as Rect;
  let visible = intersect(full, { x: 0, y: 0, width: vp.width, height: vp.height });
  const clips: Rect[] = await target.evaluate((el) => {
    const out: { x: number; y: number; width: number; height: number }[] = [];
    for (let p = el.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      const clipsY = s.overflowY !== 'visible';
      const clipsX = s.overflowX !== 'visible';
      if (clipsX || clipsY) {
        const r = p.getBoundingClientRect();
        out.push({ x: r.x, y: r.y, width: r.width, height: r.height });
      }
      // A position:fixed overlay is not clipped by the ancestors above it (no transform/filter on them), so stop here.
      if (s.position === 'fixed') break;
    }
    return out;
  });
  for (const c of clips) visible = intersect(visible, c);
  const shown = `${label} @ ${vp.width}x${vp.height}: full=${JSON.stringify(full)} visible=${JSON.stringify(visible)}`;
  expect(visible.width, `${shown} (width)`).toBeGreaterThanOrEqual(full.width - 0.5);
  expect(visible.height, `${shown} (height)`).toBeGreaterThanOrEqual(full.height - 0.5);
  expect(full.y, `${shown} (top on screen)`).toBeGreaterThanOrEqual(0);
  expect(full.y + full.height, `${shown} (bottom on screen)`).toBeLessThanOrEqual(vp.height);
}

/**
 * Measures the open modal. `inner` is the box that is drawn (not a full-screen overlay), `submit` the action
 * the user presses. The row is written before the assertions, so a failing viewport still leaves its numbers.
 */
async function measure(
  page: Page,
  modal: string,
  inner: Locator,
  submit: Locator,
  opts: { clickable?: boolean } = {},
) {
  const vp = page.viewportSize() ?? { width: 0, height: 0 };
  await expect(submit, `${modal}: the action button is visible`).toBeVisible();
  // Scrolls only a body that scrolls on its own; a footer button that is out of the viewport stays out.
  await submit.scrollIntoViewIfNeeded();

  const box = await inner.boundingBox();
  const sb = await submit.boundingBox();
  const submitIsHit = await submit.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return hit !== null && (hit === el || el.contains(hit));
  });
  const outOfView = await inner.evaluate(
    (root, a) => {
      const inScrollBody = (el: Element) => {
        for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
          const s = getComputedStyle(p);
          if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && p.scrollHeight > p.clientHeight) return true;
        }
        return false;
      };
      const out: string[] = [];
      for (const el of Array.from(root.querySelectorAll(a.sel))) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (inScrollBody(el)) continue;
        if (r.top < 0 || r.left < 0 || r.bottom > a.vh || r.right > a.vw) {
          const label = ((el as HTMLElement).innerText || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 40);
          out.push(`${label} [top=${Math.round(r.top)} bottom=${Math.round(r.bottom)} left=${Math.round(r.left)} right=${Math.round(r.right)}]`);
        }
      }
      return out;
    },
    { sel: 'button, a, input, textarea, select, [role="button"]', vw: vp.width, vh: vp.height },
  );
  const boxClipped = box === null || box.y < 0 || box.y + box.height > vp.height;
  const submitClipped = sb === null || sb.y < 0 || sb.y + sb.height > vp.height || sb.x < 0 || sb.x + sb.width > vp.width;
  // The action must also sit inside its own box: a button cut off by an overflow-hidden box is clipped even on screen.
  const submitInBox =
    sb !== null && box !== null &&
    sb.x >= box.x && sb.y >= box.y && sb.x + sb.width <= box.x + box.width && sb.y + sb.height <= box.y + box.height;
  const clipped = boxClipped || submitClipped || !submitInBox || !submitIsHit || outOfView.length > 0;
  const row: Row = {
    modal,
    viewport: `${vp.width}x${vp.height}`,
    box: box ? { top: Math.round(box.y), bottom: Math.round(box.y + box.height) } : null,
    submit: sb ? { top: Math.round(sb.y), bottom: Math.round(sb.y + sb.height), left: Math.round(sb.x), right: Math.round(sb.x + sb.width) } : null,
    submitIsHit,
    outOfView,
    verdict: clipped ? 'tasiyor' : 'tasmiyor',
  };
  writeFileSync(join(SHOTS, `measure-${TAG}-${modal}-${vp.width}x${vp.height}.json`), JSON.stringify(row, null, 2) + '\n');
  await page.screenshot({ path: join(SHOTS, `${TAG}-${modal}-${vp.width}x${vp.height}.png`) });

  expect(boxClipped, `${modal} @ ${row.viewport}: box outside the viewport`).toBe(false);
  expect(submitClipped, `${modal} @ ${row.viewport}: submit outside the viewport`).toBe(false);
  expect(submitInBox, `${modal} @ ${row.viewport}: submit cut off by its own box`).toBe(true);
  expect(submitIsHit, `${modal} @ ${row.viewport}: submit is covered or clipped`).toBe(true);
  expect(outOfView, `${modal} @ ${row.viewport}: controls outside the viewport`).toEqual([]);
  if (opts.clickable ?? true) {
    // Trial press: Playwright scrolls, checks actionability and hit-testing, and does not click.
    await submit.click({ trial: true });
  }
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
      // The overlay is the role=dialog; the drawn box inside it is the max-w-md panel.
      const dialog = page.getByRole('dialog', { name: /Hesabınızı silmek/ });
      await expect(dialog).toBeVisible();
      await measure(page, 'privacy-delete', dialog.locator('div.max-w-md'), dialog.getByRole('button', { name: 'Evet, Sil' }));
    });

    test('approvals new request', async ({ page }) => {
      await signIn(page);
      await page.goto(`/tr/${F.slug}/approvals`);
      const add = page.getByTestId('approval-new');
      await expectHydrated(add);
      await add.click();
      const submit = page.getByTestId('approval-create-submit');
      await expect(submit).toBeVisible();
      // This modal is a plain div (no role=dialog): its inner box is the nearest max-w-lg ancestor of the submit.
      const inner = submit.locator('xpath=ancestor::div[contains(@class,"max-w-lg")][1]');
      await measure(page, 'approvals-new', inner, submit, { clickable: await submit.isEnabled() });
    });

    test('approval reject modal', async ({ page }) => {
      await signIn(page);
      await page.goto(`/tr/${F.slug}/approvals`);
      const reject = page.getByTestId(`reject-${PENDING_APPROVAL_ID}`);
      await expectHydrated(reject);
      await reject.click();
      const inner = page.locator('div.max-w-md').filter({ has: page.locator('textarea') });
      await expect(inner).toBeVisible();
      await measure(page, 'approvals-reject', inner, inner.getByRole('button', { name: 'Reddi Kaydet' }), { clickable: false });
    });

    test('team member removal alertdialog', async ({ page }) => {
      await signIn(page);
      await page.goto(`/tr/${F.slug}/settings/members`);
      const remove = page.locator(`button[aria-label*="${F.memberName}"]`).first();
      await expectHydrated(remove);
      await remove.click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toBeVisible();
      await measure(page, 'team-remove', dialog, dialog.getByRole('button', { name: 'Evet, çıkar' }));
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
      await measure(page, 'blog-link', linkDialog, linkDialog.getByRole('button', { name: 'Uygula' }));
      await page.keyboard.press('Escape');
      await toolbar.getByRole('button', { name: 'Görsel' }).click();
      const imageDialog = page.getByRole('dialog', { name: 'Görsel ekle' });
      await expect(imageDialog).toBeVisible();
      await measure(page, 'blog-image', imageDialog, imageDialog.getByRole('button', { name: 'Uygula' }));
    });

    test('admin cascade confirm: longest list (M1 off, seven dependents)', async ({ page }) => {
      await signInAs(page, { id: BLOG_ADMIN.userId, email: BLOG_ADMIN.email, tenantId: BLOG_ADMIN.tenantId, role: 'TENANT_OWNER', isPlatformAdmin: true });
      await page.goto('/tr/admin/modules');
      await page.locator('#admin-tenant-select').selectOption(CASCADE_TENANT.id);
      // The module row is the div whose id badge reads M1 (requirement pills in other rows use the same text, not this class).
      const row = page.locator('div.rounded-xl').filter({ has: page.locator('span.font-bold', { hasText: new RegExp(`^${CASCADE_TARGET}$`) }) }).first();
      await expectHydrated(row.getByRole('button', { name: 'OFF', exact: true }));
      await row.getByRole('button', { name: 'OFF', exact: true }).click();
      const heading = page.getByRole('heading', { name: /Bağlantılı Kapatmayı Onaylayın/ });
      await expect(heading).toBeVisible();
      const inner = heading.locator('xpath=ancestor::div[contains(@class,"max-w-md")][1]');
      const listed = inner.locator('div[class*="bg-amber/10"] > div');
      await expect(listed).toHaveCount(CASCADE_LIST.length);
      const ids = (await listed.allInnerTexts()).map((text) => text.match(/\((M\d+)\)/)?.[1] ?? '').sort();
      expect(ids).toEqual([...CASCADE_LIST].sort());
      await measure(page, 'admin-cascade', inner, inner.getByRole('button', { name: 'Bağlı Tüm Modülleri Kapat' }));
    });

    test('demo checkout summary: longest cart, all four catalogue lines', async ({ page }) => {
      await page.addInitScript((cart) => {
        window.localStorage.setItem('fonbridge_cart_items_v2', JSON.stringify(cart));
        window.localStorage.setItem(
          'fabrika_cookie_consent',
          JSON.stringify({ necessary: true, analytics: false, marketing: false, time: new Date(Date.now() - 60_000).toISOString(), version: 'draft-2026-11-18' }),
        );
      }, DEMO_CART);
      // Checkout refuses a plan next to another line (NG-696), so the server prices each line on its own and the
      // answers are joined here. This test measures the modal; the refusal is covered by the NG-696 live test.
      await page.route('**/api/billing/checkout', async (route) => {
        const { items, ...rest } = route.request().postDataJSON() as { items: unknown[] };
        const answers: { totalMinor: number; lines: unknown[] }[] = [];
        for (const item of items) {
          const response = await route.fetch({ postData: { ...rest, items: [item] } });
          expect(response.status(), await response.text()).toBe(200);
          answers.push(await response.json());
        }
        await route.fulfill({
          json: {
            ...answers[0],
            totalMinor: answers.reduce((sum, answer) => sum + answer.totalMinor, 0),
            lines: answers.flatMap((answer) => answer.lines),
          },
        });
      });
      await signIn(page);
      await page.goto(`/tr/${F.slug}/settings/billing`);
      const opener = page.getByRole('button', { name: 'Sepeti aç' });
      await expectHydrated(opener);
      await opener.click();
      const proceed = page.getByRole('button', { name: 'Stripe ile ödemeye geç' });
      await expect(proceed).toBeVisible();
      await proceed.click();
      const heading = page.getByRole('heading', { name: 'Stripe ödeme simülasyonu' });
      await expect(heading).toBeVisible();
      const inner = heading.locator('xpath=ancestor::div[contains(@class,"max-w-md")][1]');
      // One row per cart line; the total row also carries `flex`, so the line rows are picked by `text-ink`.
      await expect(inner.locator('div.bg-ground > div.flex.text-ink')).toHaveCount(DEMO_CART.length);
      await measure(page, 'demo-checkout', inner, inner.getByRole('button', { name: 'Test ödemesini tamamla (demo)' }));
    });

    test.describe('evidence upload modal (B-1)', () => {
      test.beforeAll(async () => {
        await evidence.setup();
      });
      test.afterAll(async () => {
        await evidence.teardown();
      });

      async function openUpload(page: Page) {
        await evidence.signIn(page);
        await expectHydrated(page.getByRole('button', { name: /Yeni Belge Yükle/ }).first());
        await page.getByRole('button', { name: /Yeni Belge Yükle/ }).first().click();
        const submit = page.getByTestId('evidence-upload-submit');
        await expect(submit).toBeVisible();
        return { submit, inner: submit.locator('xpath=ancestor::div[contains(@class,"max-w-lg")][1]') };
      }

      test('first state: header and submit stay on screen', async ({ page }) => {
        const { submit, inner } = await openUpload(page);
        await measure(page, 'evidence-upload', inner, submit, { clickable: false });
      });

      test('refused file: the error appears and the header and submit still fit (real click)', async ({ page }) => {
        const { submit, inner } = await openUpload(page);
        await page.locator('input[type="file"]').setInputFiles({ name: REFUSED_FILE, mimeType: 'text/plain', buffer: Buffer.from('not evidence') });
        await page.getByTestId('evidence-upload-category').selectOption('CAT-01');
        await expect(submit).toBeEnabled();
        await submit.click();
        // The server refuses the type; the exact copy is not asserted, only that the error box is shown.
        const errorBox = page.getByTestId('evidence-upload-error');
        await expect(errorBox).toBeVisible();
        // The error box itself must be fully on screen, not only partly, and not hidden by the scroll body.
        await expectFullyInView(page, errorBox, 'evidence-upload-error');
        // The form body keeps its own scroll area on short screens (the fields stay reachable).
        const body = submit.locator('xpath=ancestor::form[1]/div[contains(@class,"overflow-y-auto")]');
        expect(await body.evaluate((el) => getComputedStyle(el).overflowY), 'form body scrolls').toBe('auto');
        // The refusal writes nothing.
        expect(await prisma.evidence.count({ where: { tenantId: evidence.tenantId, fileName: REFUSED_FILE } })).toBe(0);
        await measure(page, 'evidence-upload-error', inner, submit, { clickable: true });
      });
    });
  });
}
