/**
 * Deadline text for the in-app fund-call list (NG-404). Shows the reader's own clock and
 * Brussels time side by side, because calls close on Brussels time (CLAUDE.md rule 10).
 * Pure, so the rule is covered by a unit test instead of the page.
 */

export const CALL_DEADLINE_TZ = 'Europe/Brussels';

export type DeadlineDisplay = { known: true; local: string; brussels: string } | { known: false };

/**
 * `iso` is a UTC instant from the API. A missing or unparsable value is *unknown*, not a date
 * the reader should see as "today". `local` uses the browser's zone; `brussels` is fixed.
 */
export function deadlineDisplay(iso: string | null | undefined, intlLocale: string): DeadlineDisplay {
  if (!iso) return { known: false };
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return { known: false };
  const format = (timeZone?: string) =>
    new Intl.DateTimeFormat(intlLocale, {
      dateStyle: 'medium',
      timeStyle: 'short',
      ...(timeZone ? { timeZone } : {}),
    }).format(at);
  return { known: true, local: format(), brussels: format(CALL_DEADLINE_TZ) };
}
