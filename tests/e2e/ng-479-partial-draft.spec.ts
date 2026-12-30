import { test, expect } from '@playwright/test';
import { withTenant } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { seedIdentity, cleanupIdentity, signInAs } from './fixtures/session';

/**
 * NG-479 (NG-466 Ö1 / NG-474 DoD) — a draft in which one section fails is saved in part, and the
 * editor names the section that was left blank and says why, in the browser, end to end.
 *
 * The M2 page drafts with the `generic` template, and a tenant's own template wins over the platform
 * one (templates.ts findAccessibleTemplateByKey). So the test adds a tenant `generic` template with
 * three sections on its own opportunity, which has no note yet (the generate button is shown only
 * then): `summary` and `impact` are answered by the e2e fake provider (E2E_FAKE_AI, FAKE_ANSWERS);
 * the middle section `e2e-failing-section` is scripted to fail (FAKE_FAILURES). No key, no model.
 * Workers is 1, so no other spec reads the tenant template while it exists; afterAll removes it.
 */

const SHOTS = shotsDir('NG-479-screenshots');
const SUFFIX = Math.random().toString(36).slice(2, 8);
const OPP_ID = `e2e-ng479-opp-${SUFFIX}`;
const TEMPLATE_ID = `e2e-ng479-template-${SUFFIX}`;
const USER = {
  userId: 'e2e-ng479-partial-draft',
  email: 'ng479-partial-draft@e2e.fabrika.test',
  role: 'TENANT_OWNER' as const,
  tenantId: 'demo-tenant',
};

// The fake provider still goes through the real credit reservation, so the shared demo tenant gets
// a grant for this run; the run's grant and its M2 debits are removed afterwards.
const GRANT_REF = `ng479-e2e-grant-${SUFFIX}`;
// Read when the worker loads this file, just before its tests: no debit of this run is older.
const startedAt = new Date();

const FAILING_LABEL = 'Bölüm hatası (e2e)';

test.describe.serial('concept note partial draft — one section fails', () => {
  test.beforeAll(async () => {
    await seedIdentity({ ...USER, workspaceIds: [] });
    await withTenant(USER.tenantId, async (tx) => {
      await tx.opportunity.create({
        data: {
          id: OPP_ID,
          tenantId: USER.tenantId,
          workspaceId: 'demo-workspace',
          title: 'NG-479 e2e fırsatı',
          stage: 'G0',
          status: 'ACTIVE',
        },
      });
      await tx.creditLedger.create({
        data: { tenantId: USER.tenantId, delta: 100, reason: 'purchase', refId: GRANT_REF },
      });
      await tx.conceptTemplate.create({
        data: {
          id: TEMPLATE_ID,
          tenantId: USER.tenantId,
          key: 'generic',
          name: 'NG-479 partial draft template',
          version: '1',
          schema: [
            { key: 'summary', labelKey: 'Yönetici özeti', maxWords: 100, promptKey: 'Write the summary.' },
            { key: 'e2e-failing-section', labelKey: FAILING_LABEL, maxWords: 100, promptKey: 'Write the failing section.' },
            { key: 'impact', labelKey: 'Beklenen etki', maxWords: 100, promptKey: 'Write the impact.' },
          ],
        },
      });
    });
  });

  test.afterAll(async () => {
    await withTenant(USER.tenantId, async (tx) => {
      await tx.conceptNote.deleteMany({ where: { opportunityId: OPP_ID, tenantId: USER.tenantId } });
      await tx.opportunity.deleteMany({ where: { id: OPP_ID, tenantId: USER.tenantId } });
      await tx.conceptTemplate.deleteMany({ where: { id: TEMPLATE_ID, tenantId: USER.tenantId } });
      await tx.creditLedger.deleteMany({ where: { tenantId: USER.tenantId, refId: GRANT_REF } });
      await tx.creditLedger.deleteMany({
        where: {
          tenantId: USER.tenantId,
          refId: { startsWith: 'M2:Drafting section:' },
          createdAt: { gte: startedAt },
        },
      });
    });
    await cleanupIdentity([USER.userId]);
  });

  test('the draft keeps the two sections that were written and names the blank one with its reason', async ({ page, baseURL }) => {
    test.skip(process.env.E2E_FAKE_AI !== 'true', 'needs the scripted fake provider of the dev e2e server (playwright.config.ts)');
    await signInAs(page, { id: USER.userId, email: USER.email, tenantId: USER.tenantId, role: USER.role }, baseURL as string);
    await page.goto(`/tr/main/opportunities/${OPP_ID}/m2`);

    await page.getByRole('button', { name: 'YZ ile Taslak Üret' }).click();

    // The notice names the blank section and the reason (UNKNOWN); it is an error band, not a success.
    // NG-665: the notice comes only after the server has spent its retries on the failing section
    // (llm.ts withRetry: 1000 + 2000 + 4000 ms backoff, then the failure is recorded), and the response
    // reaches the page after that. On a slow CI machine the 10 s expect default was too short for that
    // wait. The window below covers the retry budget plus the response on a slow machine; the expected
    // text itself is unchanged, and the window is set on this one assertion only.
    const notice = page.getByTestId('concept-note-error');
    await expect(notice).toHaveText(
      `Taslak kısmen kaydedildi. Yazılamayan bölümler: ${FAILING_LABEL}. Bu bölümleri elle yazın. Yazılabilen bölümlerin kredisi zaten harcandı. Taslak üretilemedi. Lütfen yeniden deneyin; sorun sürerse yöneticinize bildirin.`,
      { timeout: 30_000 }
    );
    await expect(page.getByTestId('concept-note-result')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('React error');

    // Three sections on the page: the two written ones carry the fake text, the failed one is blank.
    const editors = page.locator('textarea');
    await expect(editors).toHaveCount(3);
    await expect(editors.nth(0)).toHaveValue(/yönetici özeti/);
    await expect(editors.nth(1)).toHaveValue('');
    await expect(editors.nth(2)).toHaveValue(/beklenen etki/);
    await page.screenshot({ path: `${SHOTS}/01-partial-draft-notice.png`, fullPage: true });

    // The partial draft is saved: every template key is there, the failed one empty.
    const note = await withTenant(USER.tenantId, (tx) =>
      tx.conceptNote.findFirst({ where: { opportunityId: OPP_ID, tenantId: USER.tenantId } })
    );
    expect(note).not.toBeNull();
    const content = (note?.content ?? {}) as Record<string, string>;
    expect(Object.keys(content).sort()).toEqual(['e2e-failing-section', 'impact', 'summary']);
    expect(content['e2e-failing-section']).toBe('');
    expect(content.summary).toMatch(/yönetici özeti/);
    expect(content.impact).toMatch(/beklenen etki/);
  });
});
