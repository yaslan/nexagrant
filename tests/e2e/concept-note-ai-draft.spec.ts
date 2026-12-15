import { test, expect } from '@playwright/test';
import { withTenant } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { seedIdentity, cleanupIdentity, signInAs } from './fixtures/session';

/**
 * NG-456 — "YZ ile Taslak Üret" on /opportunities/<id>/m2 printed
 * "İşlem başarısız: Minified React error #441" on the 6 December live test
 * (the action threw on a missing embedding key). The happy path, end to end:
 * the draft fills all three sections of the platform `generic` template in
 * place (the fake provider of E2E_FAKE_AI answers them; no key is set and the
 * background search is skipped), Save is on screen, the editor links back to
 * the opportunity, and the saved note is on the concept-note list.
 */

const SHOTS = shotsDir('NG-456-screenshots');
const SUFFIX = Math.random().toString(36).slice(2, 8);
const OPP_ID = `e2e-ng456-opp-${SUFFIX}`;
const USER = {
  userId: 'e2e-ng456-ai-draft',
  email: 'ng456-ai-draft@e2e.fabrika.test',
  role: 'TENANT_OWNER' as const,
  tenantId: 'demo-tenant',
};

// The fake provider still goes through the real price reservation, so the shared demo tenant gets
// a grant for this run; it and this run's M2 draft debits are removed afterwards.
const GRANT_REF = `ng456-e2e-grant-${SUFFIX}`;
// Read when the worker loads this file, just before its tests: no debit of this run is older.
const startedAt = new Date();

test.describe.serial('concept note AI draft — sections, Save, back link, list', () => {
  test.beforeAll(async () => {
    await seedIdentity({ ...USER, workspaceIds: [] });
    await withTenant(USER.tenantId, async (tx) => {
      await tx.opportunity.create({
        data: {
          id: OPP_ID,
          tenantId: USER.tenantId,
          workspaceId: 'demo-workspace',
          title: 'NG-456 e2e fırsatı',
          stage: 'G0',
          status: 'ACTIVE',
        },
      });
      await tx.creditLedger.create({
        data: { tenantId: USER.tenantId, delta: 100, reason: 'purchase', refId: GRANT_REF },
      });
    });
  });

  test.afterAll(async () => {
    await withTenant(USER.tenantId, async (tx) => {
      await tx.conceptNote.deleteMany({ where: { opportunityId: OPP_ID, tenantId: USER.tenantId } });
      await tx.opportunity.deleteMany({ where: { id: OPP_ID, tenantId: USER.tenantId } });
      await tx.creditLedger.deleteMany({ where: { tenantId: USER.tenantId, refId: GRANT_REF } });
      // The reservations this run's drafts wrote (llm.ts refId `M2:<purpose>:<uuid>`).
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

  // A production server (E2E_WEB_SERVER=start) has no fake provider and no key: the live
  // situation of 6 December. The editor must say so in Turkish, never "React error #441",
  // and save no note. Under `dev` the fake provider answers these sections, so it is skipped.
  test('without a provider key the editor explains it in Turkish', async ({ page, baseURL }) => {
    test.skip(process.env.E2E_FAKE_AI === 'true', 'the fake provider answers these sections; run with E2E_WEB_SERVER=start');
    await signInAs(page, { id: USER.userId, email: USER.email, tenantId: USER.tenantId, role: USER.role }, baseURL as string);
    await page.goto(`/tr/main/opportunities/${OPP_ID}/m2`);

    await page.getByRole('button', { name: 'YZ ile Taslak Üret' }).click();
    const error = page.getByTestId('concept-note-error');
    await expect(error).toHaveText(
      'Taslak üretilemedi: bu ortamda yapay zekâ hizmeti yapılandırılmamış. Yöneticinize bildirin. Kredi harcanmadı.'
    );
    await expect(page.locator('body')).not.toContainText('React error');
    await expect(page.getByTestId('concept-note-save')).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/00-no-key-turkish-error.png`, fullPage: true });

    const notes = await withTenant(USER.tenantId, (tx) =>
      tx.conceptNote.count({ where: { opportunityId: OPP_ID, tenantId: USER.tenantId } })
    );
    expect(notes).toBe(0);
  });

  test('draft fills three sections, Save keeps the edit, note is listed', async ({ page, baseURL }) => {
    test.skip(process.env.E2E_FAKE_AI !== 'true', 'needs the fake provider of the dev e2e server (playwright.config.ts)');
    await signInAs(page, { id: USER.userId, email: USER.email, tenantId: USER.tenantId, role: USER.role }, baseURL as string);
    await page.goto(`/tr/main/opportunities/${OPP_ID}/m2`);

    // Save and the way back are there before any draft exists.
    await expect(page.getByTestId('concept-note-save')).toBeVisible();
    await expect(page.getByTestId('concept-note-back')).toHaveAttribute('href', `/tr/main/pipeline/${OPP_ID}`);

    await page.getByRole('button', { name: 'YZ ile Taslak Üret' }).click();
    // The e2e fixture has no background documents, so the draft is ungrounded (B1):
    // the editor says its figures need checking instead of the plain success text.
    await expect(page.getByTestId('concept-note-result')).toContainText('arka plan belgesi yoktu');
    await expect(page.getByTestId('concept-note-error')).toHaveCount(0);

    const editors = page.locator('textarea');
    await expect(editors).toHaveCount(3);
    await expect(editors.nth(0)).toHaveValue(/yönetici özeti/);
    await expect(editors.nth(1)).toHaveValue(/hedefler/);
    await expect(editors.nth(2)).toHaveValue(/beklenen etki/);
    await page.screenshot({ path: `${SHOTS}/01-draft-three-sections.png`, fullPage: true });

    const note = await withTenant(USER.tenantId, (tx) =>
      tx.conceptNote.findFirst({ where: { opportunityId: OPP_ID, tenantId: USER.tenantId } })
    );
    expect(note).not.toBeNull();
    expect(Object.keys((note?.content ?? {}) as Record<string, string>).sort()).toEqual(['impact', 'objectives', 'summary']);

    // An edit after the draft goes through the always-visible Save.
    await editors.nth(0).press('ControlOrMeta+End');
    await editors.nth(0).pressSequentially(' elle ek');
    await page.getByTestId('concept-note-save').click();
    await expect(page.getByTestId('concept-note-result')).toHaveText('Taslak kaydedildi.');
    await expect
      .poll(async () => {
        const saved = await withTenant(USER.tenantId, (tx) => tx.conceptNote.findUnique({ where: { id: note!.id } }));
        return (saved?.content as Record<string, string> | undefined)?.summary ?? '';
      })
      .toContain('elle ek');

    await page.goto('/tr/main/konsept-notlar');
    await expect(page.locator(`a[href="/tr/main/concept-notes/${note!.id}"]`)).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/02-concept-note-list.png`, fullPage: true });
  });
});
