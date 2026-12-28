/**
 * The calls list as one whole (NG-641). SEDIA pages are read in full, then this turns them into the
 * list a visitor sees: one row per topic, only the rows whose effective status was asked for, in
 * SEDIA's order, and cut into pages. Pure, so the rule is unit-tested without the route.
 */
import { filterByEffectiveStatus } from './calls-status-filter';
import type { TopicStatusCode } from './call-display';

/**
 * One row per identifier. Across the sources the last record wins, the same rule the nightly K1 job uses
 * (k1-daily-calls.ts `dedupeByIdentifier`). SEDIA's own duplicate copies are settled earlier, in the
 * adapter (`pickFreshestRows`, NG-647), so this list never sees two SEDIA rows for one identifier.
 */
export function dedupeByIdentifier<T extends { identifier: string }>(rows: readonly T[]): T[] {
  const byIdentifier = new Map<string, T>();
  for (const row of rows) byIdentifier.set(row.identifier, row);
  return [...byIdentifier.values()];
}

/** The whole visible list: deduplicated, filtered by effective status (a passed deadline reads CLOSED). */
export function buildFullCallList<T extends { identifier: string; status: TopicStatusCode; nextDeadlineAt?: string | null }>(
  rows: readonly T[],
  requested: readonly TopicStatusCode[],
  now: Date,
): Array<T & { status: TopicStatusCode }> {
  return filterByEffectiveStatus(dedupeByIdentifier(rows), requested, now);
}

/**
 * Whether one SEDIA read is whole: no page failed, no shape drift was seen, and it read at least the
 * rows it should. One rule for both the route's `partial` flag and whether the read may be remembered
 * (NG-641 I1, I2). `expectedRows` is what the read should hold: SEDIA's total for a walk, the page's
 * share of that total for a single page. `rowsRead` counts the raw rows BEFORE duplicate copies are
 * settled, so a topic SEDIA lists twice is not taken for a missing row (NG-647 B-1).
 */
export function sediaReadIsWhole(
  read: { errors: readonly string[]; schemaDrift: readonly string[]; rowsRead: number },
  expectedRows: number,
): boolean {
  return read.errors.length === 0 && read.schemaDrift.length === 0 && read.rowsRead >= expectedRows;
}

/** Rows a page holds when SEDIA counts `totalResults` and the page is `page` (1-based) of `pageSize`. */
export function expectedPageRows(totalResults: number, page: number, pageSize: number): number {
  return Math.max(0, Math.min(pageSize, totalResults - (page - 1) * pageSize));
}

/** One page (1-based) of an already complete list. Past the last page the slice is empty. */
export function pageSlice<T>(list: readonly T[], page: number, pageSize: number): T[] {
  return list.slice((page - 1) * pageSize, page * pageSize);
}
