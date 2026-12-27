/**
 * The calls list as one whole (NG-641). SEDIA pages are read in full, then this turns them into the
 * list a visitor sees: one row per topic, only the rows whose effective status was asked for, in
 * SEDIA's order, and cut into pages. Pure, so the rule is unit-tested without the route.
 */
import { filterByEffectiveStatus } from './calls-status-filter';
import type { TopicStatusCode } from './call-display';

/**
 * One row per identifier. SEDIA can list one topic twice across its pages; the last record wins,
 * the same rule the nightly K1 job uses (k1-daily-calls.ts `dedupeByIdentifier`).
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

/** One page (1-based) of an already complete list. Past the last page the slice is empty. */
export function pageSlice<T>(list: readonly T[], page: number, pageSize: number): T[] {
  return list.slice((page - 1) * pageSize, page * pageSize);
}
