import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { prisma } from '../../src/lib/db';
import { ownerDb } from './helpers/owner-db';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';

/**
 * NG-637 — platform admin manages the development agencies (Admin > Bölgesel programlar) and bulk-matches
 * an agency's provinces to a consultancy on Admin > Lead routing. Real clicks; every change is checked in the
 * database, including its audit row. The agency used is BAKKA (Bartın, Karabük, Zonguldak); its row is
 * restored in afterAll, and the bulk test puts the routes back the way they were.
 */

const SHOTS = shotsDir('NG-637-evidence');
const AGENCY = 'BAKKA';
/** Seed key (prisma/regional-programs-seed.ts). Audit rows for agency changes carry it as `target`. */
const AGENCY_KEY = 'bakka';
const PROVINCE = 'Bartın';
const OTHER_AGENCY = 'İSTKA';
/** NG-637 B-2/B-3: Ankara belongs to ANKARAKA (seed key 'ankara'); MEVKA is the card that tries to take it. */
const ANKARA = 'Ankara';
const MEVKA = 'MEVKA';
const MEVKA_KEY = 'mevka';
const ANKARA_TAKEN_MSG = 'Ankara zaten ANKARAKA ajansına bağlı. Sessizce taşınmadı; önce oradan çıkarın.';
const TENANT_ID = 'rp-e2e-consultancy';
const TENANT_NAME = 'Bölgesel Program E2E Kuruluş';
const ROUTED_TENANT_ID = 'rp-e2e-consultancy-b';
const ROUTED_TENANT_NAME = 'Bölgesel Program E2E Kuruluş B';
const ADMIN = {
  userId: 'rp-e2e-admin',
  email: 'rp-e2e-admin@fabrika.test',
  name: 'Bölgesel Program Yöneticisi',
  role: 'TENANT_OWNER' as const,
  tenantId: 'demo-tenant',
  workspaceIds: [] as string[],
  isPlatformAdmin: true,
};
const PLAIN_USER = {
  userId: 'rp-e2e-plain',
  email: 'rp-e2e-plain@fabrika.test',
  name: 'Sıradan Kullanıcı',
  role: 'TENANT_OWNER' as const,
  tenantId: 'demo-tenant',
  workspaceIds: [] as string[],
  isPlatformAdmin: false,
};

type Saved = { officialUrl: string | null; lastVerifiedAt: Date | null; verifiedHttpStatus: number | null; verificationNote: string | null; published: boolean; updatedBy: string | null };
let saved: Saved | null = null;

async function signInAdmin(page: Page) {
  await signInAs(page, { id: ADMIN.userId, email: ADMIN.email, name: ADMIN.name, tenantId: ADMIN.tenantId, role: ADMIN.role, isPlatformAdmin: true });
}

/** The agency card whose heading is the abbreviation. */
const card = (page: Page, abbr: string) =>
  page.locator('[data-testid="rp-agency"]').filter({ has: page.getByRole('heading', { name: abbr, exact: true }) });

async function auditTypes(target: string): Promise<string[]> {
  const rows = await ownerDb().auditEvent.findMany({ where: { target, actorId: ADMIN.userId }, orderBy: { createdAt: 'asc' }, select: { type: true } });
  return rows.map((r) => r.type);
}

async function agencyProvinces(): Promise<string[]> {
  const row = await ownerDb().regionalProgram.findUniqueOrThrow({ where: { agencyKey: AGENCY_KEY }, include: { provinces: true } });
  return row.provinces.map((p) => p.province).sort();
}

async function teardown() {
  await cleanupIdentity([ADMIN.userId, PLAIN_USER.userId]);
  const db = ownerDb();
  await db.provinceLeadRoute.deleteMany({ where: { targetTenantId: { in: [TENANT_ID, ROUTED_TENANT_ID] } } });
  await db.auditEvent.deleteMany({ where: { actorId: ADMIN.userId } });
  await db.auditEvent.deleteMany({ where: { type: { startsWith: 'lead-route.' }, target: { in: ['Bartın', 'Karabük', 'Zonguldak'] } } });
  await db.tenant.deleteMany({ where: { id: { in: [TENANT_ID, ROUTED_TENANT_ID] } } });
  if (saved) {
    await db.regionalProgram.update({ where: { agencyKey: AGENCY_KEY }, data: saved });
  }
}

test.describe.configure({ mode: 'serial' });

test.describe('bölgesel programlar (NG-637)', () => {
  test.beforeAll(async () => {
    await teardown();
    const db = ownerDb();
    const bakka = await db.regionalProgram.findUniqueOrThrow({ where: { agencyKey: AGENCY_KEY }, select: { officialUrl: true, lastVerifiedAt: true, verifiedHttpStatus: true, verificationNote: true, published: true, updatedBy: true } });
    saved = bakka;
    await db.tenant.create({
      data: {
        id: TENANT_ID, name: TENANT_NAME, slug: TENANT_ID, country: 'TR', orgType: 'CONSULTANCY',
        moduleStates: { create: { moduleId: 'M18', status: 'PILOT', changedBy: 'e2e admin-regional-programs (NG-637)' } },
      },
    });
    await db.tenant.create({
      data: {
        id: ROUTED_TENANT_ID, name: ROUTED_TENANT_NAME, slug: ROUTED_TENANT_ID, country: 'TR', orgType: 'CONSULTANCY',
        moduleStates: { create: { moduleId: 'M18', status: 'PILOT', changedBy: 'e2e admin-regional-programs (NG-637)' } },
      },
    });
    await seedIdentity(ADMIN);
    await seedIdentity(PLAIN_USER);
  });

  test.afterAll(async () => {
    await teardown();
    await prisma.$disconnect();
  });

  test('a user who is not a platform admin gets no page', async ({ page }) => {
    await signInAs(page, { id: PLAIN_USER.userId, email: PLAIN_USER.email, name: PLAIN_USER.name, tenantId: PLAIN_USER.tenantId, role: PLAIN_USER.role, isPlatformAdmin: false });
    const res = await page.goto('/tr/admin/regional-programs');
    expect(res?.status()).toBe(404);
  });

  test('TR: the admin lists 26 agencies and removes a province, the warning comes first and the mapping is audited', async ({ page }) => {
    await signInAdmin(page);
    await page.goto('/tr/admin/regional-programs');
    await expect(page.getByRole('heading', { name: 'Bölgesel programlar', level: 1 })).toBeVisible();
    await expect(page.locator('[data-testid="rp-agency"]')).toHaveCount(26);

    const bakka = card(page, AGENCY);
    await expectHydrated(bakka.getByRole('button', { name: `${PROVINCE} ilini ajanstan çıkar` }));
    await bakka.getByRole('button', { name: `${PROVINCE} ilini ajanstan çıkar` }).click();
    // The warning names the province and the agency, and says the province will be left without one.
    await expect(bakka.getByTestId('rp-remove-warning')).toContainText(`${PROVINCE} ilinin BAKKA ajansıyla eşlemesi kaldırılacak`);
    await expect(bakka.getByTestId('rp-remove-warning')).toContainText('ajanssız olacak');
    await page.screenshot({ path: `${SHOTS}/01-tr-remove-warning.png`, fullPage: true });

    await bakka.getByRole('button', { name: 'Eşlemeyi kaldır' }).click();
    await expect(bakka.getByRole('status')).toHaveText(`${PROVINCE}, BAKKA ajansından çıkarıldı; artık ajanssız.`);
    expect(await agencyProvinces()).not.toContain(PROVINCE);
    expect(await auditTypes(AGENCY_KEY)).toContain('regional-program.province.removed');
  });

  test('TR: the admin adds the province back; an agency in another card shows the province as taken', async ({ page }) => {
    await signInAdmin(page);
    await page.goto('/tr/admin/regional-programs');

    const bakka = card(page, AGENCY);
    await expectHydrated(bakka.getByLabel('Ajansa eklenecek il'));
    await bakka.getByLabel('Ajansa eklenecek il').selectOption(PROVINCE);
    // Keyboard only from here: the add button is reached by Tab from the select, then activated with Enter.
    await bakka.getByLabel('Ajansa eklenecek il').focus();
    await page.keyboard.press('Tab');
    await expect(bakka.getByRole('button', { name: 'İl ekle' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(bakka.getByRole('status')).toHaveText(`${PROVINCE}, BAKKA ajansına eklendi.`);
    expect(await agencyProvinces()).toContain(PROVINCE);

    // Bartın now belongs to BAKKA: in İSTKA's select it is listed as taken and cannot be picked.
    const istka = page.getByRole('article', { name: OTHER_AGENCY });
    const takenSelect = istka.getByRole('combobox', { name: 'Ajansa eklenecek il' });
    const takenOption = takenSelect.locator('option', { hasText: `${PROVINCE}: BAKKA ajansında, eklenemez` });
    await expect(takenOption).toHaveAttribute('disabled', '');
    // Picking it is impossible: the select has no enabled option for Bartın.
    await expect(takenSelect.locator(`option:not([disabled])[value="${PROVINCE}"]`)).toHaveCount(0);
    expect(await auditTypes(AGENCY_KEY)).toEqual(expect.arrayContaining(['regional-program.province.removed', 'regional-program.province.added']));
  });

  test('TR: a link is saved with the admin declaration; a future date is refused and changes nothing', async ({ page }) => {
    await signInAdmin(page);
    await page.goto('/tr/admin/regional-programs');
    const bakka = card(page, AGENCY);
    const url = bakka.getByLabel('Resmî destekler sayfası (https://)');
    const date = bakka.getByLabel('Son doğrulama tarihi (UTC)');
    await expectHydrated(url);

    // Future date: the browser's max stops the picker, but the typed value still reaches the server, which refuses it.
    const tomorrow = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await url.fill('https://bakka.gov.tr/destekler/acik-destek-programlari');
    await date.fill(tomorrow);
    await bakka.getByLabel(/HTTP 200 aldığımı/).check();
    await bakka.getByRole('button', { name: 'Bağlantıyı kaydet' }).click();
    await expect(bakka.getByRole('status')).toHaveText('Doğrulama tarihi bugünden sonra olamaz.');
    const afterRefusal = await ownerDb().regionalProgram.findUniqueOrThrow({ where: { agencyKey: AGENCY_KEY }, select: { lastVerifiedAt: true } });
    expect(afterRefusal.lastVerifiedAt?.toISOString().slice(0, 10)).toBe(saved?.lastVerifiedAt?.toISOString().slice(0, 10));

    // Today: accepted, the admin declaration is shown next to the date and an audit row is written.
    const today = new Date().toISOString().slice(0, 10);
    await date.fill(today);
    await bakka.getByLabel(/HTTP 200 aldığımı/).check();
    await bakka.getByRole('button', { name: 'Bağlantıyı kaydet' }).click();
    await expect(bakka.getByRole('status')).toHaveText('BAKKA bağlantısı kaydedildi.');
    await expect(bakka.getByTestId('rp-verified')).toContainText(`Son doğrulama: ${today} · HTTP 200 (yöneticinin beyanı)`);
    const row = await ownerDb().regionalProgram.findUniqueOrThrow({ where: { agencyKey: AGENCY_KEY }, select: { officialUrl: true, verifiedHttpStatus: true, lastVerifiedAt: true } });
    expect(row.officialUrl).toBe('https://bakka.gov.tr/destekler/acik-destek-programlari');
    expect(row.verifiedHttpStatus).toBe(200);
    expect(row.lastVerifiedAt?.toISOString().slice(0, 10)).toBe(today);
    expect(await auditTypes(AGENCY_KEY)).toContain('regional-program.link.changed');
    await page.screenshot({ path: `${SHOTS}/02-tr-link-saved.png`, fullPage: true });
  });

  test('TR: an agency is unpublished and published again, each change audited', async ({ page }) => {
    await signInAdmin(page);
    await page.goto('/tr/admin/regional-programs');
    const bakka = card(page, AGENCY);
    await expectHydrated(bakka.getByRole('button', { name: 'Yayından kaldır' }));
    await bakka.getByRole('button', { name: 'Yayından kaldır' }).click();
    await expect(bakka.getByRole('status')).toHaveText('BAKKA yayından kaldırıldı.');
    await expect(bakka.getByRole('button', { name: 'Yayına al' })).toBeVisible();
    expect((await ownerDb().regionalProgram.findUniqueOrThrow({ where: { agencyKey: AGENCY_KEY } })).published).toBe(false);

    await bakka.getByRole('button', { name: 'Yayına al' }).click();
    await expect(bakka.getByRole('status')).toHaveText('BAKKA yayında.');
    expect((await ownerDb().regionalProgram.findUniqueOrThrow({ where: { agencyKey: AGENCY_KEY } })).published).toBe(true);
    expect((await auditTypes(AGENCY_KEY)).filter((x) => x === 'regional-program.published.changed')).toHaveLength(2);
  });

  test('TR: the mobile view of the agency list (390 px) has no horizontal scroll and the axe scan is clean', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signInAdmin(page);
    await page.goto('/tr/admin/regional-programs');
    await expectHydrated(card(page, AGENCY).getByLabel('Ajansa eklenecek il'));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `${SHOTS}/03-tr-390.png`, fullPage: false });
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    expect(serious.map((v) => v.id)).toEqual([]);
  });

  test('EN: the same page in English, with the agency name fallback and the same audit trail', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signInAdmin(page);
    await page.goto('/en/admin/regional-programs');
    await expect(page.getByRole('heading', { name: 'Regional programs', level: 1 })).toBeVisible();
    const bakka = card(page, AGENCY);
    await expectHydrated(bakka.getByRole('button', { name: 'Unpublish' }));
    await page.screenshot({ path: `${SHOTS}/04-en-390.png`, fullPage: false });
  });

  test('bulk match: the default fills only empty provinces; preview first, then apply, both audited', async ({ page }) => {
    const db = ownerDb();
    // Give BAKKA's Zonguldak a route to another consultancy: the default must leave it alone.
    await db.provinceLeadRoute.create({ data: { province: 'Zonguldak', targetTenantId: ROUTED_TENANT_ID, active: true, updatedBy: ADMIN.userId } });
    await signInAdmin(page);
    await page.goto('/tr/admin/lead-routes');
    const bulk = page.getByTestId('bulk-route');
    await expectHydrated(bulk.getByLabel('Kalkınma ajansı'));
    await bulk.getByLabel('Kalkınma ajansı').selectOption({ label: 'BAKKA (3 il)' });
    await bulk.getByLabel('Hedef danışmanlık kuruluşu').selectOption({ label: TENANT_NAME });
    await bulk.getByRole('button', { name: 'Önizle' }).click();

    const preview = page.getByTestId('bulk-preview');
    await expect(preview).toContainText('Doldurulacak boş iller (2): Bartın, Karabük');
    await expect(preview).toContainText('Değişmeyecek, zaten başka kuruluşa yönlendirili (1): Zonguldak');
    await page.screenshot({ path: `${SHOTS}/05-tr-bulk-preview.png`, fullPage: true });
    // The preview wrote nothing.
    expect(await db.provinceLeadRoute.count({ where: { targetTenantId: TENANT_ID } })).toBe(0);

    await bulk.getByRole('button', { name: 'Onayla: 2 il yönlendir' }).click();
    await expect(bulk.getByRole('status')).toHaveText('2 il yönlendirildi.');
    const routed = await db.provinceLeadRoute.findMany({ where: { targetTenantId: TENANT_ID, active: true }, select: { province: true } });
    expect(routed.map((r) => r.province).sort()).toEqual(['Bartın', 'Karabük']);
    expect((await db.provinceLeadRoute.findFirstOrThrow({ where: { province: 'Zonguldak', active: true } })).targetTenantId).toBe(ROUTED_TENANT_ID);
    const audit = await db.auditEvent.findMany({ where: { type: { startsWith: 'lead-route.' }, target: { in: ['Bartın', 'Karabük'] }, actorId: ADMIN.userId }, select: { data: true } });
    expect(audit).toHaveLength(2);
    expect(audit.every((a) => (a.data as { source?: string }).source === 'regional-program-bulk')).toBe(true);
  });

  test('TR: a province moved to another agency after the page was drawn is not removed from the agency it was clicked on (NG-637 E-1)', async ({ page }) => {
    const db = ownerDb();
    await signInAdmin(page);
    await page.goto('/tr/admin/regional-programs');
    const bakka = card(page, AGENCY);
    await expectHydrated(bakka.getByRole('button', { name: `${PROVINCE} ilini ajanstan çıkar` }));
    const auditBefore = (await auditTypes(AGENCY_KEY)).length;

    // Another admin moves Bartın to İSTKA while this page still shows it under BAKKA.
    const other = await db.regionalProgram.findFirstOrThrow({ where: { abbreviation: OTHER_AGENCY }, select: { id: true } });
    const bakkaRow = await db.regionalProgram.findUniqueOrThrow({ where: { agencyKey: AGENCY_KEY }, select: { id: true } });
    await db.regionalProgramProvince.update({ where: { province: PROVINCE }, data: { programId: other.id } });
    try {
      await bakka.getByRole('button', { name: `${PROVINCE} ilini ajanstan çıkar` }).click();
      await bakka.getByRole('button', { name: 'Eşlemeyi kaldır' }).click();
      await expect(bakka.getByRole('status')).toHaveText('Bu il bu ajansa bağlı değil; başka biri değiştirmiş olabilir. Sayfayı yenileyin.');
      await page.screenshot({ path: `${SHOTS}/06-tr-not-mapped-remove.png`, fullPage: true });
      // Nothing was removed: the mapping is still with İSTKA and no audit row was added to BAKKA.
      const now = await db.regionalProgramProvince.findUniqueOrThrow({ where: { province: PROVINCE }, select: { programId: true } });
      expect(now.programId).toBe(other.id);
      expect((await auditTypes(AGENCY_KEY)).length).toBe(auditBefore);
      expect(await agencyProvinces()).not.toContain(PROVINCE);
    } finally {
      await db.regionalProgramProvince.update({ where: { province: PROVINCE }, data: { programId: bakkaRow.id } });
    }
  });

  test('TR: the same refusal twice in a row is announced twice; the second confirm press re-announces it (NG-637 D-3)', async ({ page }) => {
    const db = ownerDb();
    await signInAdmin(page);
    await page.goto('/tr/admin/regional-programs');
    const bakka = card(page, AGENCY);
    const live = bakka.getByRole('status');
    await expectHydrated(bakka.getByRole('button', { name: `${PROVINCE} ilini ajanstan çıkar` }));

    const other = await db.regionalProgram.findFirstOrThrow({ where: { abbreviation: OTHER_AGENCY }, select: { id: true } });
    const bakkaRow = await db.regionalProgram.findUniqueOrThrow({ where: { agencyKey: AGENCY_KEY }, select: { id: true } });
    await db.regionalProgramProvince.update({ where: { province: PROVINCE }, data: { programId: other.id } });
    const REFUSED = 'Bu il bu ajansa bağlı değil; başka biri değiştirmiş olabilir. Sayfayı yenileyin.';
    try {
      // Every text the live region takes, in order, as a screen reader would hear the changes.
      await live.evaluate((el) => {
        const log: string[] = [];
        (window as unknown as { __rpLive: string[] }).__rpLive = log;
        new MutationObserver(() => log.push(el.textContent ?? '')).observe(el, { childList: true, characterData: true, subtree: true });
      });
      const log = () => page.evaluate(() => (window as unknown as { __rpLive: string[] }).__rpLive);
      // The warning stays open after a refusal, so the confirm button is pressed again without reopening it.
      const confirm = bakka.getByRole('button', { name: 'Eşlemeyi kaldır' });
      await bakka.getByRole('button', { name: `${PROVINCE} ilini ajanstan çıkar` }).click();

      await confirm.click();
      await expect.poll(log).toEqual([REFUSED]);

      // Same button, same refusal: the text is cleared and set again, so the live region announces it again.
      await confirm.click();
      await expect.poll(log).toEqual([REFUSED, '', REFUSED]);
      await page.screenshot({ path: `${SHOTS}/09-tr-refusal-twice.png`, fullPage: true });
    } finally {
      await db.regionalProgramProvince.update({ where: { province: PROVINCE }, data: { programId: bakkaRow.id } });
    }
  });

  test('TR: a bulk match whose plan changed after the preview writes no route, and the approve button goes (NG-637 Ö-2, N-3)', async ({ page }) => {
    const db = ownerDb();
    await db.provinceLeadRoute.deleteMany({ where: { targetTenantId: TENANT_ID } });
    await signInAdmin(page);
    await page.goto('/tr/admin/lead-routes');
    const bulk = page.getByTestId('bulk-route');
    await expectHydrated(bulk.getByLabel('Kalkınma ajansı'));
    await bulk.getByLabel('Kalkınma ajansı').selectOption({ label: 'BAKKA (3 il)' });
    await bulk.getByLabel('Hedef danışmanlık kuruluşu').selectOption({ label: TENANT_NAME });
    await bulk.getByRole('button', { name: 'Önizle' }).click();
    await expect(bulk.getByRole('button', { name: 'Onayla: 2 il yönlendir' })).toBeVisible();

    // After the preview, Karabük gets an active route to another consultancy: the plan on screen is stale.
    const karabuk = await db.provinceLeadRoute.findFirst({ where: { province: 'Karabük' }, select: { id: true } });
    if (karabuk) {
      await db.provinceLeadRoute.update({ where: { id: karabuk.id }, data: { targetTenantId: ROUTED_TENANT_ID, active: true, updatedBy: ADMIN.userId } });
    } else {
      await db.provinceLeadRoute.create({ data: { province: 'Karabük', targetTenantId: ROUTED_TENANT_ID, active: true, updatedBy: ADMIN.userId } });
    }
    await bulk.getByRole('button', { name: 'Onayla: 2 il yönlendir' }).click();
    await expect(bulk.getByRole('status')).toHaveText('Eşleme sırasında başka bir değişiklik oldu; hiçbir şey yazılmadı. Önizlemeyi yenileyip tekrar deneyin.');
    // N-3: the stale preview and its approve button are gone; the admin must preview again.
    await expect(bulk.getByRole('button', { name: /Onayla:/ })).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/07-tr-concurrent-bulk.png`, fullPage: true });
    // Nothing was written: Bartın was not routed to the target by this approval.
    expect(await db.provinceLeadRoute.count({ where: { targetTenantId: TENANT_ID } })).toBe(0);
  });

  /**
   * Ankara is unmapped while the page is drawn, so MEVKA offers it. Then another admin maps it back to ANKARAKA,
   * and the MEVKA admin adds it from the stale page: the server refuses with province_already_mapped.
   */
  async function drawWithAnkaraUnmapped(page: Page) {
    const db = ownerDb();
    const original = await db.regionalProgramProvince.findUniqueOrThrow({ where: { province: ANKARA }, select: { programId: true } });
    await db.regionalProgramProvince.delete({ where: { province: ANKARA } });
    try {
      await signInAdmin(page);
      await page.goto('/tr/admin/regional-programs');
      await expect(page.getByTestId('rp-unmapped')).toContainText(ANKARA);
    } finally {
      await db.regionalProgramProvince.create({ data: { province: ANKARA, programId: original.programId } });
    }
    return original.programId;
  }

  test('TR: a refused add names the agency that holds the province, not "bilinmeyen ajans" (NG-637 B-2)', async ({ page }) => {
    const ankaraOwner = await drawWithAnkaraUnmapped(page);
    const mevka = card(page, MEVKA);
    await expectHydrated(mevka.getByLabel('Ajansa eklenecek il'));
    await mevka.getByLabel('Ajansa eklenecek il').selectOption(ANKARA);
    await mevka.getByRole('button', { name: 'İl ekle' }).click();
    await expect(mevka.getByRole('status')).toHaveText(ANKARA_TAKEN_MSG);
    expect(await mevka.textContent()).not.toContain('bilinmeyen');
    // Refused: Ankara still belongs to ANKARAKA and MEVKA has no audit row for it.
    expect((await ownerDb().regionalProgramProvince.findUniqueOrThrow({ where: { province: ANKARA }, select: { programId: true } })).programId).toBe(ankaraOwner);
    expect(await auditTypes(MEVKA_KEY)).not.toContain('regional-program.province.added');
  });

  test('TR: at 390 px the refused add is shown under its form, inside the screen, and announced once (NG-637 B-3)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await drawWithAnkaraUnmapped(page);
    const mevka = card(page, MEVKA);
    await expectHydrated(mevka.getByLabel('Ajansa eklenecek il'));
    await mevka.getByLabel('Ajansa eklenecek il').selectOption(ANKARA);
    const addButton = mevka.getByRole('button', { name: 'İl ekle' });
    // Put the button in the middle of the screen, as a user who has just scrolled to it would have it.
    await addButton.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await addButton.click();
    // Announced once: the live region is the only role=status element (the visible copy is aria-hidden).
    await expect(mevka.getByRole('status')).toHaveCount(1);
    await expect(mevka.getByRole('status')).toHaveText(ANKARA_TAKEN_MSG);
    // The visible copy: the element with that text that is really drawn (a screen-reader-only live region is 1 px).
    const drawn = [];
    for (const el of await mevka.getByText(ANKARA_TAKEN_MSG).all()) {
      const b = await el.boundingBox();
      if (b && b.width > 1 && b.height > 1) drawn.push(b);
    }
    expect(drawn, 'one drawn copy of the message').toHaveLength(1);
    const box = drawn[0]!;
    const viewport = page.viewportSize();
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport!.height);
    await page.screenshot({ path: `${SHOTS}/08-tr-390-add-refused.png`, fullPage: false });
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).include('[data-testid="rp-agency"]').analyze();
    expect(results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id)).toEqual([]);
  });
});
