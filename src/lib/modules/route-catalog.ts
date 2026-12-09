/**
 * Catalog of every page that really exists under
 * `src/app/[locale]/(app)/[workspace]/`.
 *
 * Manifest routes are validated against this catalog, so a manifest can never
 * claim a page that does not exist. The catalog itself is kept honest by
 * `tests/modules/route-catalog.test.ts`, which walks the app directory and
 * fails when the two drift apart.
 *
 * Turkish pages under `[workspace]` are thin re-exports of the English page
 * (e.g. `ortaklar/page.tsx` re-exports `partners/page.tsx`). They are recorded
 * as aliases, not as separate routes, so route ownership stays unambiguous.
 */

/** Canonical (English) workspace page paths, relative to `/[locale]/[workspace]/`. */
export const WORKSPACE_ROUTE_CATALOG = [
  'approvals',
  'calls',
  'calls/[id]',
  'concept-notes',
  'concept-notes/[id]',
  'dashboard',
  'evidence',
  'modules/budget-wp',
  'modules/call-fit',
  'modules/compliance',
  'modules/expert-pool',
  'modules/interreg-review',
  'modules/post-award',
  'modules/tr-layer',
  'musteri-hatti',
  'musteri-hatti/duplicates',
  'musteri-hatti/import',
  'musteri-hatti/leads',
  'musteri-hatti/leads/[id]',
  'musteri-hatti/pipeline',
  'musteri-hatti/tasks',
  'notifications',
  'opportunities/[id]/application',
  'opportunities/[id]/briefs',
  'opportunities/[id]/documents',
  'opportunities/[id]/evaluations',
  'opportunities/[id]/evaluations/panel',
  'opportunities/[id]/m2',
  'opportunities/[id]/matching',
  'partners',
  'partners/[pic]',
  'partners/leaders',
  'partners/resources',
  'pipeline',
  'pipeline/[id]',
  'pipeline/[id]/consortium',
  'pipeline/[id]/gates/[gate]',
  'proje-fikri',
  'relationships',
  'relationships/[id]',
  'reports/person-days',
  'settings',
  'settings/api-keys',
  'settings/billing',
  'settings/calendar',
  'settings/experts',
  'settings/first-message',
  'settings/gates',
  'settings/members',
  'settings/modules',
  'settings/plan',
  'settings/privacy',
  'settings/profile',
  'tto',
  'uzman/atamalar',
  'uzman/cagri/[id]',
] as const;

export type WorkspaceRoutePath = (typeof WORKSPACE_ROUTE_CATALOG)[number];

/** Turkish page path → the canonical page it re-exports. */
export const WORKSPACE_ROUTE_ALIASES: Record<string, WorkspaceRoutePath> = {
  ayarlar: 'settings',
  'ayarlar/faturalama': 'settings/billing',
  'ayarlar/ilk-mesaj': 'settings/first-message',
  'ayarlar/uzmanlar': 'settings/experts',
  'ayarlar/gizlilik': 'settings/privacy',
  'ayarlar/kapilar': 'settings/gates',
  'ayarlar/moduller': 'settings/modules',
  'ayarlar/plan': 'settings/plan',
  'ayarlar/profil': 'settings/profile',
  'ayarlar/takvim': 'settings/calendar',
  'ayarlar/uyeler': 'settings/members',
  cagrilar: 'calls',
  'cagrilar/[id]': 'calls/[id]',
  firsatlar: 'pipeline',
  'firsatlar/[id]': 'pipeline/[id]',
  iliskiler: 'relationships',
  kanitlar: 'evidence',
  'konsept-notlar': 'concept-notes',
  bildirimler: 'notifications',
  'onay-merkezi': 'approvals',
  ortaklar: 'partners',
  'ortaklar/kaynaklar': 'partners/resources',
  panel: 'dashboard',
  'tto-hizlandirici': 'tto',
};

const CATALOG_SET: ReadonlySet<string> = new Set(WORKSPACE_ROUTE_CATALOG);

export function isKnownWorkspaceRoute(path: string): path is WorkspaceRoutePath {
  return CATALOG_SET.has(path);
}

/** Maps a Turkish alias onto its canonical page; returns other paths unchanged. */
export function canonicalWorkspaceRoute(path: string): string {
  return WORKSPACE_ROUTE_ALIASES[path] ?? path;
}
