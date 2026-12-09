/**
 * Relevance order for the calls list (NG-462). SEDIA ranks its own hits; this ranks the rows of
 * the page the user is looking at, by how the search text meets the call:
 *
 *   4  the topic or call code equals the search text        (HORIZON-CL5-2027-HERITAGE-03)
 *   3  the topic or call code starts with the search text   (HORIZON-CL5-2027)
 *   2  the title contains it
 *   1  the description contains it
 *   0  no field contains it
 *
 * Rows with the same tier keep the order they came in (SEDIA's), so the sort is stable. An empty
 * search text ranks every row 0, which leaves the list as it was.
 *
 * Scope: this orders only the rows it is given. The calls page passes it the rows of one SEDIA page,
 * so "relevance" means "within this page". An exact code that sits on a later SEDIA page is moved
 * to the top of page 1 by the server (`pinExactFirst`, NG-462 K-2), not by this sort.
 *
 * A broad prefix does not separate rows: "HORIZON" is a prefix of every HORIZON-… call, so all of
 * them get tier 3 and keep SEDIA's order. Only a full code or a longer prefix tells rows apart
 * (NG-462 K-3).
 */

export interface RelevanceFields {
  /** SEDIA topic identifier, e.g. `HORIZON-CL5-2027-HERITAGE-03-01`. */
  identifier: string;
  /** SEDIA call identifier, e.g. `HORIZON-CL5-2027-HERITAGE-03`, when published. */
  callIdentifier?: string | null;
  title?: string | null;
  description?: string | null;
}

export const RELEVANCE_TIER = {
  CODE_EXACT: 4,
  CODE_PREFIX: 3,
  TITLE: 2,
  TEXT: 1,
  NONE: 0,
} as const;

/**
 * NFC, then `toLowerCase()`, then the combining dot above (U+0307) is removed. `toLowerCase()`
 * turns the Turkish capital dotted İ (U+0130) into "i" + U+0307, so without the removal "İklim"
 * would fold to "i\u0307klim" and a search for "iklim" would miss it (NG-462 K-1). Removing it makes
 * "İ" fold to "i", the same as the query typed in lower case.
 *
 * Dotless ı (U+0131) folds to "i" too (NG-487). The capital I lower-cases to "i", so "IŞIK" and
 * "ışık" both fold to "işik" and meet. The cost: "ı" and "i" are one letter for search, so "ısı"
 * also finds "isi". Folding the capital I to ı instead broke Latin codes ("HORIZON" became "HORızON")
 * and was dropped.
 */
function fold(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\u0130/g, 'i')
    .toLowerCase()
    .replace(/\u0307/g, '')
    .replace(/\u0131/g, 'i')
    .trim();
}

/** The relevance tier of one call for a search text. Pure; no I/O. */
export function relevanceTier(fields: RelevanceFields, query: string): number {
  const q = fold(query);
  if (q === '') return RELEVANCE_TIER.NONE;

  const codes = [fields.identifier, fields.callIdentifier ?? ''].map(fold).filter((c) => c !== '');
  if (codes.some((c) => c === q)) return RELEVANCE_TIER.CODE_EXACT;
  if (codes.some((c) => c.startsWith(q))) return RELEVANCE_TIER.CODE_PREFIX;
  if (fold(fields.title ?? '').includes(q)) return RELEVANCE_TIER.TITLE;
  if (fold(fields.description ?? '').includes(q)) return RELEVANCE_TIER.TEXT;
  return RELEVANCE_TIER.NONE;
}

/**
 * Puts `exact` first and drops any other row with the same identifier, so a call listed twice is
 * shown once. When the page did not already hold it, it is added and the list is cut back to
 * `maxLength` from the end, so the page never grows past the cap. With `exact` null the list is
 * returned as it was. Pure; the input is not changed.
 */
export function pinExactFirst<T extends { identifier: string }>(
  items: readonly T[],
  exact: T | null,
  maxLength: number,
): T[] {
  if (exact === null) return [...items];
  const rest = items.filter((item) => item.identifier !== exact.identifier);
  return [exact, ...rest].slice(0, Math.max(1, maxLength));
}

/**
 * Returns a new array, most relevant first. `fieldsOf` maps one item to the fields ranked; items
 * are not changed. Stable: equal tiers keep their input order.
 */
export function sortByRelevance<T>(items: readonly T[], query: string, fieldsOf: (item: T) => RelevanceFields): T[] {
  const ranked = items.map((item, index) => ({ item, index, tier: relevanceTier(fieldsOf(item), query) }));
  ranked.sort((a, b) => b.tier - a.tier || a.index - b.index);
  return ranked.map((r) => r.item);
}
