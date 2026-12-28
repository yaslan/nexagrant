/**
 * Deadline instants of funding calls (NG-644). Calls close at 17:00 Brussels time, so a deadline
 * that names only a day means 17:00 in Brussels: 16:00 UTC in winter, 15:00 UTC in summer.
 * Stored values stay UTC (CLAUDE.md rule 10); this file only turns the source's text into that UTC
 * instant. Pure, so the rule is covered by unit tests.
 */
import { zonedTimeToUtc } from './beta/checkin-schedule';

/** The zone every call closes in (CLAUDE.md rule 10). */
export const CALL_CLOSE_TZ = 'Europe/Brussels';

/** Hour a call closes when the source names only the day. */
export const CALL_CLOSE_HOUR = 17;

/**
 * `YYYY-MM-DD`, then optionally `T` or a space and `HH:MM[:SS[.fff]]`, then optionally one suffix,
 * then the end of the text. Anything after the suffix makes the text invalid (no silent truncation).
 */
const DEADLINE_TEXT =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** SEDIA writes Brussels wall-clock time with this label; it is not an offset. */
const SEDIA_BRUSSELS_LABEL = '+0000';

/** Parses `+hh:mm`, `+hhmm`, `-hh:mm`, `-hhmm` or `Z` into minutes east of UTC; null when out of range. */
function offsetMinutes(suffix: string): number | null {
  if (suffix === 'Z') return 0;
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(suffix);
  if (!m) return null;
  const hours = Number(m[2]);
  const minutes = Number(m[3]);
  if (hours > 23 || minutes > 59) return null;
  const magnitude = hours * 60 + minutes;
  return m[1] === '-' ? -magnitude : magnitude;
}

/**
 * Deadline text → UTC instant.
 *   - No suffix, or the SEDIA label `+0000`: the time is Brussels wall-clock time.
 *   - `Z`, `+00:00`, or any other offset: a real offset; the instant is that wall clock minus it.
 *   - A day with no time, or the SEDIA label with midnight (`T00:00`): the day is known and the time
 *     is not, so the call closes at 17:00 Brussels. A real-offset midnight is an ordinary time.
 * Returns null for text that is not a real date and time (`2027-02-31`, `25:00`, trailing junk).
 */
export function brusselsDeadlineToIso(raw: string): string | null {
  const m = DEADLINE_TEXT.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  // Round-trip the date so 31 Feb or 29 Feb of a common year is rejected, not moved to the next month.
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
    return null;
  }

  const hasTime = m[4] !== undefined && m[5] !== undefined;
  const hour = hasTime ? Number(m[4]) : 0;
  const minute = hasTime ? Number(m[5]) : 0;
  const second = m[6] !== undefined ? Number(m[6]) : 0;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const suffix = m[7];
  const sedia = suffix === undefined || suffix === SEDIA_BRUSSELS_LABEL;
  if (sedia) {
    const dayOnly = !hasTime || (hour === 0 && minute === 0 && second === 0);
    const at = dayOnly
      ? zonedTimeToUtc(CALL_CLOSE_TZ, year, month, day, CALL_CLOSE_HOUR, 0)
      : zonedTimeToUtc(CALL_CLOSE_TZ, year, month, day, hour, minute);
    return Number.isNaN(at.getTime()) ? null : withSeconds(at, dayOnly ? 0 : second).toISOString();
  }

  const offset = offsetMinutes(suffix);
  if (offset === null) return null;
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  return new Date(wall - offset * 60_000).toISOString();
}

/** `zonedTimeToUtc` works on whole minutes; the seconds of a SEDIA wall-clock time are added here. */
function withSeconds(at: Date, second: number): Date {
  return new Date(at.getTime() + second * 1000);
}
