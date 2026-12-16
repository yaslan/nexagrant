/**
 * Server-side status filter for the in-app call list (NG-404 review, K2-2).
 *
 * The list shows the status a visitor should see (`effectiveTopicStatus`: a passed deadline is
 * CLOSED even when SEDIA still says OPEN). SEDIA filters by its own stored status, so the route
 * has to ask SEDIA for a wider set and then keep only the rows whose effective status was asked
 * for. Pure, so the rule is covered by a unit test and the route stays a thin caller.
 */
import { effectiveTopicStatus, type TopicStatusCode } from './call-display';

/** SEDIA's status codes (`mapSediaStatus` in src/lib/adapters/schemas/sedia.ts). */
export const SEDIA_STATUS_CODE: Record<TopicStatusCode, string> = {
  FORTHCOMING: '31094501',
  OPEN: '31094502',
  CLOSED: '31094503',
};

const ALL_STATUSES: TopicStatusCode[] = ['FORTHCOMING', 'OPEN', 'CLOSED'];

/**
 * The SEDIA status codes that can yield one of the requested effective statuses.
 * A passed deadline turns OPEN or FORTHCOMING into CLOSED, so asking for CLOSED means
 * asking SEDIA for every status: the stored-OPEN rows past their deadline are in there.
 */
export function sediaStatusCodesFor(requested: readonly TopicStatusCode[]): string[] {
  const wanted = requested.includes('CLOSED') ? ALL_STATUSES : requested;
  return [...new Set(wanted.map((s) => SEDIA_STATUS_CODE[s]))];
}

/**
 * Keeps the rows whose effective status (at `now`) is one of `requested`, and returns them with
 * `status` set to that effective value, so the list and its badges read the same rule. Input rows
 * are not mutated.
 */
export function filterByEffectiveStatus<T extends { status: TopicStatusCode; nextDeadlineAt?: string | null }>(
  rows: readonly T[],
  requested: readonly TopicStatusCode[],
  now: Date,
): Array<T & { status: TopicStatusCode }> {
  const out: Array<T & { status: TopicStatusCode }> = [];
  for (const row of rows) {
    const status = effectiveTopicStatus(
      { status: row.status, nextDeadlineAt: row.nextDeadlineAt ? new Date(row.nextDeadlineAt) : null },
      now,
    );
    if (requested.includes(status)) out.push({ ...row, status });
  }
  return out;
}

/**
 * True when SEDIA's `totalResults` cannot be the exact number of matching calls. SEDIA counts by
 * its stored status and does not know the deadline, so any filter that drops a row (OPEN or
 * FORTHCOMING without CLOSED, or CLOSED alone) makes the count an upper bound. Only the full set
 * keeps every row, and then the count is exact.
 */
export function totalIsUpperBound(requested: readonly TopicStatusCode[]): boolean {
  return !ALL_STATUSES.every((s) => requested.includes(s));
}

/**
 * True when this SEDIA page shows no row only because the deadline filter removed them all, and
 * a page further on exists (NG-404 PR#486-K1). The pager's "Next" is the source of truth for that:
 * `hasNextPage` is `page < totalPages`, and `totalPages` is already capped at SEDIA_RESULT_WINDOW.
 * On the last reachable page there is nothing to point to, so the plain "no results" message stays.
 * A real zero total, or an exact count with no visible row, is not this case either.
 */
export function isEmptyPageWithMoreAhead(input: {
  visibleRows: number;
  totalResults: number;
  totalIsUpperBound: boolean;
  hasNextPage: boolean;
}): boolean {
  return (
    input.visibleRows === 0 &&
    input.totalResults > 0 &&
    input.totalIsUpperBound &&
    input.hasNextPage
  );
}
