import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';
import { presentIds, requireId } from '../helpers/teardown-guard';

/**
 * NG-457 (P0 #4), end to end, with no CORDIS data under the spec's own topic (as on a fresh install):
 *
 * - "Aday Bul" on a consortium seat used to answer 200 and change nothing on screen. Now the seat
 *   says the partner data is not imported; a platform admin gets a link to /admin/cordis, a
 *   workspace user is told to ask their administrator (no link: /admin answers 404 to them).
 * - The Admin Console sidebar lists the CORDIS page, and that page shows the K2 status and the
 *   "queue the import" button. Pressing it adds the `k2-monthly-cordis` job and nothing more: no
 *   job worker runs under e2e (playwright.config.ts starts only the web server), so no import
 *   starts. A second press adds nothing. The spec removes the job it queued (only if unlocked).
 */

const SHOTS = shotsDir('NG-457-evidence');
const TENANT = 'demo-tenant';
const WS = { id: 'ng457-e2e-ws', slug: 'ng457-e2e', name: 'NG-457 e2e' };
// NG-473: the opportunity has a topic code (so the CORDIS question is asked). NG-610: the topic is
// this spec's own row with its own prefix. The matcher counts CORDIS participations under the
// first three dash parts of the code, so a seeded HORIZON-CL5-2026 code would also see rows that
// other specs (or an aborted run) left in the shared database. This prefix nothing else uses.
const PROGRAMME = 'ng457-e2e-programme';
const CALL = 'NG457-E2E-CALL';
const TOPIC = 'NG457-E2E-TOPIC-01';
const TOPIC_PREFIX = 'NG457-E2E-TOPIC';
const OPP = 'ng457-e2e-opp';
const SEAT = 'ng457-e2e-seat-research';
const SEAT_ROLE = 'research';
const URL = `/tr/${WS.slug}/pipeline/${OPP}/consortium`;
// NG-473: an opportunity whose topic code is empty → NO_TOPIC, whatever the CORDIS state.
const OPP_NO_TOPIC = 'ng457-e2e-opp-notopic';
const SEAT_NO_TOPIC = 'ng457-e2e-seat-notopic';
const URL_NO_TOPIC = `/tr/${WS.slug}/pipeline/${OPP_NO_TOPIC}/consortium`;
const ADMIN = { userId: 'ng457-e2e-admin', email: 'ng457.admin@e2e.fabrika.test', role: 'TENANT_OWNER' as const, tenantId: TENANT, isPlatformAdmin: true };
const MEMBER = { userId: 'ng457-e2e-member', email: 'ng457.member@e2e.fabrika.test', role: 'TENANT_OWNER' as const, tenantId: TENANT };

const JOB_KEY = 'k2-monthly-cordis:manual';

async function queuedK2Jobs(): Promise<number> {
  // The schema exists once anything was queued (enqueueJob migrates it); before that, 0.
  const [schema] = await prisma.$queryRaw<{ exists: boolean }[]>`
    select to_regclass('graphile_worker._private_jobs') is not null as "exists"`;
  if (!schema?.exists) return 0;
  const [row] = await prisma.$queryRaw<{ n: number }[]>`
    select count(*)::int as n from graphile_worker._private_jobs where key = ${JOB_KEY}`;
  return row?.n ?? 0;
}

async function removeQueuedK2Job() {
  if ((await queuedK2Jobs()) === 0) return;
  await prisma.$executeRaw`delete from graphile_worker._private_jobs where key = ${JOB_KEY} and locked_at is null`;
}

async function rollback() {
  await removeQueuedK2Job();
  await prisma.seatCandidate.deleteMany({ where: { seatId: { in: presentIds([SEAT, SEAT_NO_TOPIC]) } } });
  await prisma.consortiumSeat.deleteMany({ where: { opportunityId: { in: presentIds([OPP, OPP_NO_TOPIC]) } } });
  await prisma.opportunity.deleteMany({ where: { id: { in: presentIds([OPP, OPP_NO_TOPIC]) } } });
  await prisma.topic.deleteMany({ where: { identifier: TOPIC } });
  await prisma.call.deleteMany({ where: { callIdentifier: CALL } });
  await prisma.programme.deleteMany({ where: { id: PROGRAMME } });
}

async function openSeat(page: Page, who: typeof ADMIN | typeof MEMBER, url = URL) {
  requireId(SEAT, 'SEAT');
  await signInAs(page, { id: who.userId, email: who.email, tenantId: TENANT, role: who.role });
  await page.goto(url);
  await page.waitForURL(`**${url}`, { timeout: 30_000 });
  return page.getByTestId(`m8-builder-seat-${SEAT_ROLE}`);
}

test.describe('NG-457 Aday Bul with no CORDIS data', () => {
  test.beforeAll(async () => {
    await rollback();
    await seedIdentity(ADMIN, WS);
    await seedIdentity({ ...MEMBER, workspaceIds: [WS.id] });
    await prisma.moduleState.upsert({
      where: { tenantId_moduleId: { tenantId: TENANT, moduleId: 'M8' } },
      create: { tenantId: TENANT, moduleId: 'M8', status: 'ON' },
      update: { status: 'ON' },
    });
    const ws = await prisma.workspace.findFirstOrThrow({ where: { tenantId: TENANT, slug: WS.slug }, select: { id: true } });
    // Opportunity.topicId is a plain identifier (no FK); the matcher resolves it through the Topic
    // row. Own programme > call > topic chain, so the topic exists whatever the seed holds (NG-610).
    await prisma.programme.create({ data: { id: PROGRAMME, name: 'NG-457 e2e programme', sourceKey: 'fixture' } });
    const call = await prisma.call.create({ data: { programmeId: PROGRAMME, callIdentifier: CALL, title: 'NG-457 e2e call' } });
    await prisma.topic.create({ data: { callId: call.id, identifier: TOPIC, title: 'NG-457 e2e topic', deadlines: [] } });
    await prisma.opportunity.create({
      data: { id: OPP, tenantId: TENANT, workspaceId: ws.id, topicId: TOPIC, title: 'NG-457 e2e — empty CORDIS', stage: 'G0', status: 'ACTIVE' },
    });
    await prisma.consortiumSeat.create({
      data: { id: SEAT, tenantId: TENANT, opportunityId: OPP, roleKey: SEAT_ROLE, status: 'OPEN' },
    });
    await prisma.opportunity.create({
      data: { id: OPP_NO_TOPIC, tenantId: TENANT, workspaceId: ws.id, topicId: null, title: 'NG-473 e2e — no topic code', stage: 'G0', status: 'ACTIVE' },
    });
    await prisma.consortiumSeat.create({
      data: { id: SEAT_NO_TOPIC, tenantId: TENANT, opportunityId: OPP_NO_TOPIC, roleKey: SEAT_ROLE, status: 'OPEN' },
    });
  });

  test.afterAll(async () => {
    await rollback();
    await cleanupIdentity([ADMIN.userId, MEMBER.userId]);
    await prisma.$disconnect();
  });

  test.beforeEach(async () => {
    // The precondition this spec depends on: no CORDIS participation under its own topic prefix.
    // Rows other specs (or an aborted run) left under other topics are not this spec's business,
    // and it must not delete them (workers: 1, shared database).
    const underOwnPrefix = await prisma.cordisParticipation.count({
      where: { project: { topics: { some: { topicCode: { startsWith: TOPIC_PREFIX } } } } },
    });
    expect(underOwnPrefix, 'no CORDIS participation under the NG457-E2E-TOPIC prefix').toBe(0);
  });

  test('platform admin: the seat says CORDIS is not imported and links to /admin/cordis', async ({ page }) => {
    const row = await openSeat(page, ADMIN);
    await row.getByRole('button', { name: /Aday Bul/ }).click();

    const box = page.getByTestId('seat-candidates-empty');
    await expect(box).toBeVisible({ timeout: 30_000 });
    await expect(box).toHaveAttribute('data-reason', 'NO_CORDIS_DATA');
    await expect(box).toContainText('Ortak veritabanı (CORDIS) henüz içe aktarılmadı');
    const link = box.getByRole('link', { name: 'CORDIS içe aktarma sayfasını aç' });
    await expect(link).toHaveAttribute('href', '/tr/admin/cordis');
    await page.screenshot({ path: `${SHOTS}/01-aday-bul-no-cordis-admin.png`, fullPage: true });

    await link.click();
    await page.waitForURL('**/tr/admin/cordis', { timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'İçe aktarımı kuyruğa al' })).toBeVisible();
    await expect(page.getByText('Henüz içe aktarım yapılmadı')).toBeVisible();
    // The sidebar lists the page, so an admin finds it without the link too.
    await expect(page.getByRole('link', { name: /CORDIS Ortak Verisi/ })).toHaveAttribute('href', '/tr/admin/cordis');
    await page.screenshot({ path: `${SHOTS}/02-admin-cordis-status-queue.png`, fullPage: true });
  });

  test('admin console: "queue the import" adds one k2-monthly-cordis job; a second press adds none', async ({ page }) => {
    await signInAs(page, { id: ADMIN.userId, email: ADMIN.email, tenantId: TENANT, role: ADMIN.role });
    await page.goto('/tr/admin/cordis');
    expect(await queuedK2Jobs()).toBe(0);
    const runsBefore = await prisma.cordisImportRun.count();

    const button = page.getByRole('button', { name: 'İçe aktarımı kuyruğa al' });
    await button.click();
    const result = page.getByTestId('k2-queue-result');
    await expect(result).toContainText('İş kuyruğa alındı', { timeout: 30_000 });
    expect(await queuedK2Jobs()).toBe(1);
    await page.screenshot({ path: `${SHOTS}/04-admin-cordis-queued.png`, fullPage: true });

    await button.click();
    await expect(result).toContainText('zaten var', { timeout: 30_000 });
    expect(await queuedK2Jobs()).toBe(1);
    // No import ran in the request: no new CordisImportRun row.
    expect(await prisma.cordisImportRun.count()).toBe(runsBefore);
    await page.screenshot({ path: `${SHOTS}/05-admin-cordis-already-queued.png`, fullPage: true });
  });

  test('workspace user: told to ask the administrator, no admin link', async ({ page }) => {
    const row = await openSeat(page, MEMBER);
    await row.getByRole('button', { name: /Aday Bul/ }).click();

    const box = page.getByTestId('seat-candidates-empty');
    await expect(box).toBeVisible({ timeout: 30_000 });
    await expect(box).toHaveAttribute('data-reason', 'NO_CORDIS_DATA');
    await expect(box).toContainText('Yöneticinizden K2 içe aktarımını çalıştırmasını isteyin');
    await expect(box.getByRole('link')).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/03-aday-bul-no-cordis-member.png`, fullPage: true });
  });

  // NG-473: a topic code that cannot be resolved is the problem, whatever the CORDIS state. The
  // platform admin is told to fix the opportunity, not sent to the import page.
  test('no topic code: NO_TOPIC for the admin too, opportunity link, no CORDIS link', async ({ page }) => {
    const row = await openSeat(page, ADMIN, URL_NO_TOPIC);
    await row.getByRole('button', { name: /Aday Bul/ }).click();

    const box = page.getByTestId('seat-candidates-empty');
    await expect(box).toBeVisible({ timeout: 30_000 });
    await expect(box).toHaveAttribute('data-reason', 'NO_TOPIC');
    await expect(box).toContainText('Bu fırsatın çağrı/konu kodu tanınmadı');
    await expect(box.getByRole('link', { name: 'CORDIS içe aktarma sayfasını aç' })).toHaveCount(0);
    await expect(box.getByRole('link', { name: 'Fırsat sayfasını aç' })).toHaveAttribute('href', `/tr/${WS.slug}/pipeline/${OPP_NO_TOPIC}`);
    await page.screenshot({ path: `${SHOTS}/06-aday-bul-no-topic-admin.png`, fullPage: true });
  });
});
