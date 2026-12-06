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
 * Lower-cases with `toLowerCase()` after NFC normalisation, so a code typed in either form matches.
 * Turkish dotted/dotless I are not folded: "İ" lowers to "i̇", which only matches text that also
 * came through this function, and both sides always do.
 */
function fold(text: string): string {
  return text.normalize('NFC').toLowerCase().trim();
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
 * Returns a new array, most relevant first. `fieldsOf` maps one item to the fields ranked; items
 * are not changed. Stable: equal tiers keep their input order.
 */
export function sortByRelevance<T>(items: readonly T[], query: string, fieldsOf: (item: T) => RelevanceFields): T[] {
  const ranked = items.map((item, index) => ({ item, index, tier: relevanceTier(fieldsOf(item), query) }));
  ranked.sort((a, b) => b.tier - a.tier || a.index - b.index);
  return ranked.map((r) => r.item);
}
