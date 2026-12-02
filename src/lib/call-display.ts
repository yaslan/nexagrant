import { formatMinorWhole } from '@/lib/money';

/**
 * Display rules for public fund-call lists (Topic/Call rows read from the DB).
 *
 * Two bugs met here (NG-45): a topic whose deadline has passed still carried the
 * stored status OPEN/FORTHCOMING, and a call with no budget (null or 0) printed
 * as "0 EUR". Both are fixed in one place so every list reads the same rule.
 */

export type TopicStatusCode = 'OPEN' | 'FORTHCOMING' | 'CLOSED';

/**
 * The status a visitor should see. A passed deadline (UTC instant, compared with
 * the caller's `now`) makes the topic CLOSED even when the stored status is still
 * OPEN or FORTHCOMING: SEDIA/CORDIS sync lags behind the calendar.
 */
export function effectiveTopicStatus(
  row: { status: TopicStatusCode; nextDeadlineAt: Date | null },
  now: Date,
): TopicStatusCode {
  if (row.status === 'CLOSED') return 'CLOSED';
  if (row.nextDeadlineAt !== null && row.nextDeadlineAt.getTime() < now.getTime()) return 'CLOSED';
  return row.status;
}

/**
 * Prisma `where` fragment that keeps only topics whose deadline has not passed.
 * Topics without any deadline stay in (they cannot be proven closed). Same
 * boundary as `effectiveTopicStatus`: a deadline equal to `now` is still open.
 */
export function notPastDeadlineWhere(now: Date) {
  return { OR: [{ nextDeadlineAt: null }, { nextDeadlineAt: { gte: now } }] };
}

export type BudgetDisplay = { known: true; text: string } | { known: false };

/**
 * Renders a minor-unit budget for a person to read. `null`, `undefined` and any
 * value <= 0 are *unknown*, not zero: a call that publishes no budget must not
 * read as "0 EUR". The caller shows its own "budget unknown" label for
 * `{ known: false }`. Formatting goes through `formatMinorWhole` (money.ts).
 */
export function budgetDisplay(
  cents: bigint | null | undefined,
  currency: string | null | undefined,
  intlLocale: string,
): BudgetDisplay {
  if (cents === null || cents === undefined || cents <= 0n) return { known: false };
  return { known: true, text: formatMinorWhole(cents, currency?.trim() || 'EUR', intlLocale) };
}
