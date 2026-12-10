import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

import { isKnownWorkspaceRoute } from '@/lib/modules/route-catalog';
import { getWorkspaceRoute, type WorkspaceRouteKey } from '@/lib/routes';

/**
 * NG-527 — the pipeline card's "İlgili modüller" block linked four opportunity pages
 * (concept-note, evaluations, documents, application) to `pipeline/<id>/<page>`, which
 * does not exist, so each click showed "Sayfa Bulunamadı". The block now builds its
 * hrefs with `getWorkspaceRoute`, the same helper the detail page's module tabs use.
 *
 * This test pins two things:
 *  1. every link the block can produce resolves to a page the route catalog knows
 *     (the catalog itself is checked against the app directory by route-catalog tests);
 *  2. board.tsx no longer hard-codes the broken `pipeline/${opp.id}/<page>` paths.
 */

const LINKED_KEYS: WorkspaceRouteKey[] = [
  'opportunityConceptNote',
  'opportunityEvaluations',
  'opportunityDocuments',
  'opportunityApplication',
  'opportunityConsortium',
];

const OPP_ID = 'cmxgmynl5000001jg4t9nzjxb';
const BOARD = path.resolve(
  __dirname,
  '..',
  'src/app/[locale]/(app)/[workspace]/pipeline/board.tsx',
);

/** `/<locale>/<workspace>/<rest>` → the catalog path `<rest>` with the opportunity id as `[id]`. */
function catalogPathOf(href: string, locale: string, workspace: string): string {
  const prefix = `/${locale}/${workspace}/`;
  expect(href.startsWith(prefix)).toBe(true);
  return href.slice(prefix.length).replace(OPP_ID, '[id]');
}

describe('pipeline card "İlgili modüller" links', () => {
  for (const locale of ['tr', 'en'] as const) {
    test(`every linked module resolves to a catalogued page (${locale})`, () => {
      for (const key of LINKED_KEYS) {
        const href = getWorkspaceRoute(key, locale, 'default', OPP_ID);
        const catalogPath = catalogPathOf(href, locale, 'default');
        expect(isKnownWorkspaceRoute(catalogPath), `${key} → ${href}`).toBe(true);
        expect(catalogPath).toMatch(/^(opportunities\/\[id\]\/|pipeline\/\[id\]\/)/);
      }
    });
  }

  test('concept note opens the m2 page, not a pipeline sub-path', () => {
    expect(getWorkspaceRoute('opportunityConceptNote', 'tr', 'default', OPP_ID)).toBe(
      `/tr/default/opportunities/${OPP_ID}/m2`,
    );
  });

  test('board.tsx uses the route helper and not the broken pipeline sub-paths', () => {
    const source = readFileSync(BOARD, 'utf8');
    for (const page of ['concept-note', 'evaluations', 'documents', 'application']) {
      expect(source).not.toMatch(new RegExp(`pipeline/\\$\\{opp\\.id\\}/${page}\``));
    }
    // Consortium's own href (line ~997, the other card) is out of scope; the modal's consortium
    // link is checked here through the helper rather than by a regex over the whole file.
    for (const key of ['opportunityConceptNote', 'opportunityConsortium', 'opportunityEvaluations', 'opportunityDocuments', 'opportunityApplication']) {
      expect(source).toContain(`getWorkspaceRoute('${key}'`);
    }
  });
});
