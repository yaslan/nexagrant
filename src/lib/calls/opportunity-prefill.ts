import type { SediaTopic } from '@/lib/adapters/schemas/sedia';

/**
 * NG-454 — what the "new opportunity" form opens with when it is reached from a call
 * ("Proje Fırsatına Dönüştür"). Built on the server from the topic record, never from URL text:
 * the URL carries only the code, so the title, deadline and budget a user sees are the record's
 * (CLAUDE.md §7). Pure, so it is unit-tested without a database.
 *
 * Money is integer minor units + currency (§9); the deadline is a UTC instant + the zone the record
 * names (§10). A value the source does not publish stays null: the form says "unknown", never 0.
 */
export type OpportunityPrefill =
  | {
      status: 'found';
      code: string;
      title: string;
      deadlineAt: string | null;
      deadlineTz: string | null;
      budgetPerProjectCents: number | null;
      currency: string;
    }
  | { status: 'not_found' | 'unavailable'; code: string };

type DeadlineLike = { at?: unknown; tz?: unknown };

/**
 * The UTC ISO string for a date the source sent, or null when it is not a date. Never throws: an
 * unreadable date is "not published" on the form, not a failed lookup (NG-454 bulgu 1).
 */
function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' && !(value instanceof Date)) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function zoneFor(deadlines: unknown, at: string | null): string | null {
  if (!at || !Array.isArray(deadlines)) return null;
  const list = deadlines as DeadlineLike[];
  const same = list.find((d) => isoOrNull(d?.at) === at);
  const pick = same ?? list[0];
  return typeof pick?.tz === 'string' && pick.tz ? pick.tz : null;
}

function safeNumber(v: bigint | number | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= 0n ? Number(v) : null;
  return Number.isSafeInteger(v) && v >= 0 ? v : null;
}

export function prefillFromStoredTopic(topic: {
  identifier: string;
  title: string;
  nextDeadlineAt: Date | null;
  deadlines: unknown;
  budgetPerProjectCents: bigint | null;
  call: { currency: string | null } | null;
}): OpportunityPrefill {
  const deadlineAt = topic.nextDeadlineAt ? topic.nextDeadlineAt.toISOString() : null;
  const budget = safeNumber(topic.budgetPerProjectCents);
  return {
    status: 'found',
    code: topic.identifier,
    title: topic.title,
    deadlineAt,
    deadlineTz: zoneFor(topic.deadlines, deadlineAt),
    budgetPerProjectCents: budget,
    // Same rule as the call detail page: the call's currency when a budget is stored, else EUR.
    currency: (budget !== null && topic.call?.currency?.trim()) || 'EUR',
  };
}

export function prefillFromLiveTopic(topic: SediaTopic): OpportunityPrefill {
  const deadlineAt = isoOrNull(topic.nextDeadlineAt);
  return {
    status: 'found',
    code: topic.identifier,
    title: topic.title,
    deadlineAt,
    deadlineTz: zoneFor(topic.deadlines, deadlineAt),
    budgetPerProjectCents: safeNumber(topic.budgetPerProjectCents ?? null),
    // SEDIA publishes EU budgets in EUR.
    currency: 'EUR',
  };
}
