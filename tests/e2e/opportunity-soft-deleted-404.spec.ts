import { test, expect, type Page } from '@playwright/test';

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
 * NG-533 + NG-549 — a soft-deleted opportunity (`deletedAt` set) must answer 404 on every
 * `opportunities/[id]/*` page and on `pipeline/[id]/consortium`, exactly like an unknown id.
 * A live one must still open.
 *
 * Before the fix, the `findFirst` of these pages filtered only `{ id, tenantId }`, so a
 * deleted row rendered normally. `pipeline/[id]` and `pipeline/[id]/gates/[gate]` already
 * filter `deletedAt: null`; this spec pins the other pages to the same rule.
 *
 * The 404 text is checked on every deleted route, whatever its status (NG-549 Ö-3 / REVIEW-NG533):
 * a 200 that renders the not-found screen fails, and so does a 404 without it.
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

/** The shared not-found screen (src/app/not-found.tsx), title per locale (messages/*.json NotFound.title). */
const NOT_FOUND_TITLE = { tr: 'Sayfa Bulunamadı', en: 'Page Not Found' } as const;

type Locale = keyof typeof NOT_FOUND_TITLE;

interface MatrixRow {
  route: string;
  expected: number;
  got: number | null;
  /** Only for deleted routes: does the not-found title appear on the page? */
  notFoundTextShown: boolean | null;
}

/** One real navigation: HTTP status plus, for a deleted route, whether the not-found title is rendered. */
async function probe(page: Page, route: string, expected: number, locale: Locale): Promise<MatrixRow> {
  const res = await page.goto(route);
  const got = res?.status() ?? null;
  let notFoundTextShown: boolean | null = null;
  if (expected === 404) {
    // A streamed not-found screen can land after `goto` resolves: wait up to 5 s for the title,
    // then record whether it is there. A page that never shows it still fails.
    const title = page.getByText(NOT_FOUND_TITLE[locale], { exact: true }).first();
    await title.waitFor({ state: 'attached', timeout: 5_000 }).catch(() => undefined);
    notFoundTextShown = (await title.count()) > 0;
  }
  return { route, expected, got, notFoundTextShown };
}

function formatMatrix(rows: MatrixRow[]): string {
  return rows
    .map((r) => {
      const text = r.notFoundTextShown === null ? '' : `  notFoundText=${r.notFoundTextShown}`;
      return `${r.got} (want ${r.expected})  ${r.route}${text}`;
    })
    .join('\n');
}

function failingRows(rows: MatrixRow[]): MatrixRow[] {
  return rows.filter((r) => r.got !== r.expected || (r.expected === 404 && r.notFoundTextShown !== true));
}

test.describe('soft-deleted opportunity is 404 on every opportunity page (NG-533, NG-549)', () => {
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
    const rows: MatrixRow[] = [];

    for (const sub of SUB_PAGES) {
      rows.push(await probe(page, `/tr/${NF_WORKSPACE}/opportunities/${DELETED_OPP}/${sub}`, 404, 'tr'));
      rows.push(await probe(page, `/tr/${NF_WORKSPACE}/opportunities/${LIVE_OPP}/${sub}`, 200, 'tr'));
    }

    // Raw evidence: one real HTTP status per request, printed for the report.
    const table = formatMatrix(rows);
    console.log(`NG-533 HTTP matrix:\n${table}`);

    expect(failingRows(rows), `status mismatches:\n${table}`).toEqual([]);
  });

  test('pipeline/[id]/consortium: deleted 404 and live 200, in tr and en', async ({ page }) => {
    test.setTimeout(120_000);

    await signInAsNotFoundUser(page, `/tr/${NF_WORKSPACE}/dashboard`);

    const rows: MatrixRow[] = [];
    for (const locale of ['tr', 'en'] as const) {
      const base = `/${locale}/${NF_WORKSPACE}/pipeline`;
      rows.push(await probe(page, `${base}/${DELETED_OPP}/consortium`, 404, locale));
      rows.push(await probe(page, `${base}/${LIVE_OPP}/consortium`, 200, locale));
    }

    // Raw evidence for the report (NG-549 DoD: fail -> pass).
    const table = formatMatrix(rows);
    console.log(`NG-549 consortium HTTP matrix:\n${table}`);

    expect(failingRows(rows), `consortium status mismatches:\n${table}`).toEqual([]);
  });
});
