import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import {
  NF_TENANT,
  NF_WORKSPACE,
  NF_WORKSPACE_ID,
  setupNotFoundTenant,
  signInAsNotFoundUser,
  teardownNotFoundTenant,
} from './fixtures/notfound-tenant';

/**
 * NG-533 — a soft-deleted opportunity (`deletedAt` set) must answer 404 on every
 * `opportunities/[id]/*` page, exactly like an unknown id. A live one must still open.
 *
 * Before the fix, the `findFirst` of these pages filtered only `{ id, tenantId }`, so a
 * deleted row rendered normally. `pipeline/[id]` and `pipeline/[id]/gates/[gate]` already
 * filter `deletedAt: null`; this spec pins the `opportunities/[id]/*` pages to the same rule.
 *
 * Measured signed IN (signed out, `(app)` redirects to /giris and proves nothing).
 */

const LIVE_OPP = 'ng533-e2e-opp-live';
const DELETED_OPP = 'ng533-e2e-opp-deleted';

/** Every `opportunities/[id]/*` page that looks the opportunity up. */
const SUB_PAGES = [
  'briefs',
  'documents',
  'application',
  'evaluations',
  'evaluations/panel',
  'm2',
  'matching',
] as const;

test.describe('soft-deleted opportunity is 404 on every opportunities/[id] page (NG-533)', () => {
  test.beforeAll(async () => {
    await setupNotFoundTenant();
    await prisma.opportunity.upsert({
      where: { id: LIVE_OPP },
      create: {
        id: LIVE_OPP,
        tenantId: NF_TENANT,
        workspaceId: NF_WORKSPACE_ID,
        title: 'NG-533 canli firsat',
      },
      update: { deletedAt: null },
    });
    await prisma.opportunity.upsert({
      where: { id: DELETED_OPP },
      create: {
        id: DELETED_OPP,
        tenantId: NF_TENANT,
        workspaceId: NF_WORKSPACE_ID,
        title: 'NG-533 silinmis firsat',
        deletedAt: new Date(),
        deletionReason: 'NG-533 e2e fixture',
      },
      update: { deletedAt: new Date() },
    });
  });

  test.afterAll(async () => {
    await prisma.opportunity.deleteMany({ where: { id: { in: [LIVE_OPP, DELETED_OPP] } } });
    await teardownNotFoundTenant();
  });

  test('a soft-deleted opportunity 404s on every sub-page; a live one opens', async ({ page }) => {
    test.setTimeout(240_000);

    await signInAsNotFoundUser(page, `/tr/${NF_WORKSPACE}/dashboard`);

    // Collect every status first, then assert: one run shows the whole matrix, not just the first page.
    const rows: { route: string; expected: number; got: number | null }[] = [];

    for (const sub of SUB_PAGES) {
      const deleted = `/tr/${NF_WORKSPACE}/opportunities/${DELETED_OPP}/${sub}`;
      const live = `/tr/${NF_WORKSPACE}/opportunities/${LIVE_OPP}/${sub}`;

      const deletedRes = await page.goto(deleted);
      rows.push({ route: deleted, expected: 404, got: deletedRes?.status() ?? null });
      if (deletedRes?.status() === 404) {
        await expect(page.getByText('Sayfa Bulunamadı')).toBeVisible();
      }

      const liveRes = await page.goto(live);
      rows.push({ route: live, expected: 200, got: liveRes?.status() ?? null });
    }

    // Raw evidence: one real HTTP status per request, printed for the report.
    const table = rows
      .map((r) => `${r.got} (want ${r.expected})  ${r.route}`)
      .join('\n');
    console.log(`NG-533 HTTP matrix:\n${table}`);

    const failing = rows.filter((r) => r.got !== r.expected);
    expect(failing, `status mismatches:\n${table}`).toEqual([]);
  });
});
