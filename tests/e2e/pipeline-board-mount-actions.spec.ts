import { test, expect, type Page, type Route } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * NG-480 / NG-481 — the pipeline board's two mount-time Server Actions
 * (`getOpportunityFormMembers`, `getSuggestedTopics`).
 *
 * 1. A user with no member row of their own sees a message of its own, without a retry (NG-480).
 * 2. When both actions fail with a 500, the failure is shown and nothing is left unhandled:
 *    the member error under the note box, a short note in place of the suggested-topic chips.
 * 3. A request cut by leaving the board (the "Konsorsiyum" link) stays silent: no unhandled
 *    rejection, no warning, no error state (NG-481).
 */
const SHOTS = shotsDir('NG-481-screenshots');

const F = {
  tenantId: 'ng481-board-mount-tenant',
  workspaceId: 'ng481-board-mount-workspace',
  workspaceSlug: 'ng481-board-mount',
  oppId: 'ng481-board-mount-opportunity',
  oppTitle: 'NG-481 E2E — açılış action hataları',
  userId: 'ng481-board-mount-user',
  email: 'ng481-board-mount@fabrika.test',
  name: 'Ece Açılış',
} as const;

const boardUrl = (locale: 'tr' | 'en') => `/${locale}/${F.workspaceSlug}/pipeline`;

test.beforeAll(async () => {
  await prisma.tenant.upsert({
    where: { id: F.tenantId },
    update: {},
    create: { id: F.tenantId, name: 'NG-481 Board Mount E2E', slug: F.tenantId, country: 'TR', orgType: 'SME' },
  });
  await prisma.workspace.upsert({
    where: { id: F.workspaceId },
    update: {},
    create: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG-481 Board Mount E2E', slug: F.workspaceSlug },
  });
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: F.tenantId, moduleId: 'M5' } },
    update: { status: 'ON' },
    create: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'NG-481 e2e' },
  });
  await prisma.user.upsert({
    where: { id: F.userId },
    update: { email: F.email, name: F.name },
    create: { id: F.userId, email: F.email, name: F.name, locale: 'tr' },
  });
  await prisma.membership.upsert({
    where: { tenantId_userId: { tenantId: F.tenantId, userId: F.userId } },
    update: { role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
    create: {
      userId: F.userId,
      tenantId: F.tenantId,
      role: 'TENANT_OWNER',
      workspaceIds: [F.workspaceId],
      createdAt: new Date(Date.UTC(2026, 0, 1)),
    },
  });
  await prisma.opportunity.upsert({
    where: { id: F.oppId },
    update: { deletedAt: null },
    create: {
      id: F.oppId,
      tenantId: F.tenantId,
      workspaceId: F.workspaceId,
      title: F.oppTitle,
      stage: 'G0',
      ownerId: F.userId,
    },
  });
});

test.afterAll(async () => {
  await prisma.opportunity.deleteMany({ where: { id: F.oppId } });
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.user.deleteMany({ where: { id: F.userId } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });
  await prisma.$disconnect();
});

const isServerAction = (route: Route) => {
  const req = route.request();
  return req.method() === 'POST' && Boolean(req.headers()['next-action']);
};

/**
 * The layout runs Server Actions of its own on every page (the notification bell's
 * `listNotifications`), and all of them are no-argument POSTs to the same URL. The board's two are
 * told apart by their answer, so these tests fetch the real response first and only then decide.
 */
const isBoardMountAnswer = (body: string) => body.includes('"currentMember"') || body.includes('"topics":');

/** Uncaught errors (an unhandled promise rejection is one in Chromium) and the board's own warnings. */
function watchPage(page: Page) {
  const pageErrors: string[] = [];
  const boardWarnings: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.text().includes('[pipeline board]')) boardWarnings.push(msg.text());
  });
  return { pageErrors, boardWarnings };
}

async function openBoardCard(page: Page, locale: 'tr' | 'en') {
  await page.goto(boardUrl(locale));
  const card = page.getByTestId(`pipeline-card-${F.oppId}`);
  await expect(card).toBeVisible();
  const heading = card.getByRole('heading', { name: F.oppTitle });
  await expectHydrated(heading);
  await heading.click();
  return card;
}

/**
 * The member action succeeds but without the signed-in user's row: the case the session cannot be
 * seeded into (no membership means no workspace at all), so the action's answer is edited in flight.
 */
async function dropOwnMemberRow(route: Route) {
  if (!isServerAction(route)) return route.continue();
  const res = await route.fetch();
  const body = await res.text();
  if (!body.includes('"currentMember"')) return route.fulfill({ response: res, body });
  // In the RSC payload the own row is a reference into `members` ("$1:members:0"), or an object.
  const edited = body.replace(/"currentMember":("[^"]*"|\{[^}]*\})/, '"currentMember":null');
  expect(edited).not.toBe(body);
  return route.fulfill({ response: res, body: edited });
}

test('no member row of your own: its own message, no retry, "Ekle" passive (tr and en)', async ({ page, context }) => {
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });

  for (const [locale, text] of [
    ['tr', 'Bu çalışma alanında üye kaydınız yok'],
    ['en', 'You have no member record in this workspace'],
  ] as const) {
    // A page of its own per locale. Navigating a page whose action answer is still being read
    // disposes that answer, and the route handler above then throws; the session cookie is shared.
    const boardPage = await context.newPage();
    const { pageErrors } = watchPage(boardPage);
    const answers = new Set<Promise<unknown>>();
    await boardPage.route('**/*', (route) => {
      const answer = dropOwnMemberRow(route);
      answers.add(answer);
      return answer.finally(() => answers.delete(answer));
    });
    // The cookie banner is a full-screen alertdialog that swallows the card click (same as fabricated-fallbacks).
    await boardPage.addInitScript(() => {
      window.localStorage.setItem(
        'fabrika_cookie_consent',
        JSON.stringify({ necessary: true, analytics: true, marketing: true, time: new Date(Date.now() - 60_000).toISOString(), version: 'draft-2026-11-18' }),
      );
    });

    const card = await openBoardCard(boardPage, locale);
    const noMember = card.getByTestId(`pipeline-note-author-nomember-${F.oppId}`);
    await expect(noMember).toContainText(text, { timeout: 20_000 });
    // Not the load-failure message, and nothing to retry: loading again cannot add the row.
    await expect(card.getByTestId(`pipeline-note-author-error-${F.oppId}`)).toHaveCount(0);
    await expect(card.getByTestId(`pipeline-note-author-retry-${F.oppId}`)).toHaveCount(0);
    await expect(card.getByTestId(`pipeline-note-author-${F.oppId}`)).not.toContainText(/Yükleniyor|Loading/);

    await card.getByTestId(`pipeline-note-text-${F.oppId}`).fill('NG-480 notu');
    const add = card.getByTestId(`pipeline-note-add-${F.oppId}`);
    await expect(add).toBeDisabled();
    const noMemberId = await noMember.getAttribute('id');
    expect(noMemberId).toBeTruthy();
    await expect(add).toHaveAttribute('aria-describedby', noMemberId!);
    await boardPage.screenshot({ path: `${SHOTS}/01-no-member-row-${locale}.png`, fullPage: true });
    expect(pageErrors).toEqual([]);
    // Let the answers still being read finish before the page closes: closing it disposes them.
    await Promise.all([...answers]);
    await boardPage.close();
  }
});

test('both mount actions fail with a 500: the failure is shown, nothing is unhandled', async ({ page }) => {
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
  const { pageErrors, boardWarnings } = watchPage(page);

  await page.route('**/*', async (route) => {
    if (!isServerAction(route)) return route.continue();
    const res = await route.fetch();
    const body = await res.text();
    if (!isBoardMountAnswer(body)) return route.fulfill({ response: res, body });
    return route.fulfill({ status: 500, contentType: 'text/plain', body: 'NG-481 e2e: action failed' });
  });

  const card = await openBoardCard(page, 'tr');

  // The member load failure: its message and its retry under the note box.
  await expect(card.getByTestId(`pipeline-note-author-error-${F.oppId}`)).toContainText('Üye listesi yüklenemedi', {
    timeout: 20_000,
  });
  await expect(card.getByTestId(`pipeline-note-author-retry-${F.oppId}`)).toBeVisible();

  // The suggested-topic chips: a short note in their place, in the create form. Clicking the card
  // may also have opened its detail modal over the board; Escape closes it first.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId(`pipeline-modal-${F.oppId}`)).toHaveCount(0);
  await page.getByRole('button', { name: 'Yeni Fırsat Ekle' }).first().click();
  await expect(page.getByTestId('pipeline-create-form')).toBeVisible();
  await expect(page.getByTestId('pipeline-suggested-topics-error')).toContainText('Önerilen çağrılar yüklenemedi');
  // The owner picker names the failure too, rather than "Yükleniyor…" for good.
  await expect(page.getByTestId('pipeline-create-owner-empty')).toHaveText('Üye listesi yüklenemedi.');
  await page.screenshot({ path: `${SHOTS}/02-forced-500-errors-shown.png`, fullPage: true });

  // Logged for whoever debugs it, and nothing left unhandled.
  expect(boardWarnings.some((w) => w.includes('member list failed to load'))).toBe(true);
  expect(boardWarnings.some((w) => w.includes('suggested topics failed to load'))).toBe(true);
  expect(pageErrors).toEqual([]);
});

test('leaving the board while its mount actions are in flight stays silent (real click)', async ({ page }) => {
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
  const { pageErrors, boardWarnings } = watchPage(page);

  // Park the board's own mount-time actions; anything sent after the click goes through.
  let left = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/*', async (route) => {
    if (!isServerAction(route) || left) return route.continue();
    const res = await route.fetch();
    const body = await res.text();
    if (!isBoardMountAnswer(body)) return route.fulfill({ response: res, body });
    await gate;
    // The request was cut by the navigation: answer it the way the next page does, with a body
    // that is not an RSC payload, so the action's promise rejects after the board has gone.
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><p>not RSC</p>' });
  });

  const card = await openBoardCard(page, 'tr');
  left = true;
  await card.getByRole('link', { name: /Konsorsiyum/ }).click();
  await page.waitForURL(new RegExp(`/pipeline/${F.oppId}/consortium$`));
  release();

  // Longer than the board's report grace: a late report would have landed by now.
  await page.waitForTimeout(3_000);
  await page.screenshot({ path: `${SHOTS}/03-left-board-no-issue.png`, fullPage: true });
  expect(pageErrors).toEqual([]);
  expect(boardWarnings).toEqual([]);
});
