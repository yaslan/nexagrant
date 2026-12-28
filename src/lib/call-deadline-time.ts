/**
 * Deadline instants of funding calls (NG-644). Calls close at 17:00 Brussels time, so a deadline
 * that names only a day means 17:00 in Brussels: 16:00 UTC in winter, 15:00 UTC in summer.
 * Stored values stay UTC (CLAUDE.md rule 10); this file only turns the source's wall-clock text into
 * that UTC instant. Pure, so the rule is covered by unit tests.
 */
import { zonedTimeToUtc } from './beta/checkin-schedule';

/** The zone every call closes in (CLAUDE.md rule 10). */
export const CALL_CLOSE_TZ = 'Europe/Brussels';

/** Hour a call closes when the source names only the day. */
export const CALL_CLOSE_HOUR = 17;

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/;

/**
 * SEDIA's deadline text → UTC instant. SEDIA writes Brussels wall-clock time with a `+0000` label,
 * so the label is not an offset and is ignored. A bare date, or `T00:00`, means the day is known and
 * the time is not: such a deadline is 17:00 Brussels. Returns null for text that is not a date.
 */
export function brusselsDeadlineToIso(raw: string): string | null {
  const m = DATE_TIME.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const hasTime = m[4] !== undefined && m[5] !== undefined;
  const dayOnly = !hasTime || (m[4] === '00' && m[5] === '00');
  const hour = dayOnly ? CALL_CLOSE_HOUR : Number(m[4]);
  const minute = dayOnly ? 0 : Number(m[5]);

  const at = zonedTimeToUtc(CALL_CLOSE_TZ, year, month, day, hour, minute);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}
