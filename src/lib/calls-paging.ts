/**
 * SEDIA reads only the first 10 000 hits of a query: measured live, page 100 at
 * size 100 and page 200 at size 50 answer, the next page of each comes back
 * empty with `totalResults: 0`. `/api/cagrilar` rejects a page past it with 400
 * `page_out_of_window`, and the calls page stops "Next" at the same line, so
 * both read this one constant (FO-42).
 */
export const SEDIA_RESULT_WINDOW = 10_000;

/** Topics per SEDIA page in a whole-list walk (the calls route and K1, NG-641). */
export const SEDIA_PAGE_SIZE = 100;

/**
 * Longest search text the calls page sends or the route forwards to SEDIA. Both read this one
 * constant, so the URL, the request and the cache key carry the same text. An uncapped `q` made
 * every reload of a long link run one SEDIA search and one translation batch for nothing.
 */
export const CALLS_SEARCH_MAX_LENGTH = 200;

/** Cuts a search text to `CALLS_SEARCH_MAX_LENGTH` characters; shorter text is returned as it is. */
export function clampSearchText(text: string): string {
  return text.slice(0, CALLS_SEARCH_MAX_LENGTH);
}

/**
 * The last page the calls page can open. `totalResults` stays SEDIA's real
 * total (16 651 for closed grants), but only the pages inside the window can be
 * read, so the pager ends at the last of them. Never below 1, so "1 / 1" shows
 * for an empty list.
 */
export function lastReachablePage(totalResults: number, pageSize: number): number {
  const pages = Math.ceil(totalResults / pageSize);
  const windowPages = Math.floor(SEDIA_RESULT_WINDOW / pageSize);
  return Math.max(1, Math.min(pages, windowPages));
}

/**
 * Whether "Next" can open a page after `page`. It reads the same window-capped last page as the
 * pager, so a page past SEDIA's window never offers "Next": the route answers that page with
 * 400 `page_out_of_window`, and `ceil(totalResults / pageSize)` alone would still say "more".
 */
export function hasNextPage(page: number, totalResults: number, pageSize: number): boolean {
  return page < lastReachablePage(totalResults, pageSize);
}
