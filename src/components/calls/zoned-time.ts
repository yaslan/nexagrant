/** Brussels is the zone the funding calls are published and closed in (DB UTC, UI shows both). */
export const CALL_TIME_ZONE = 'Europe/Brussels';

export interface ZonedTimeParts {
  /** The instant rendered in Europe/Brussels, e.g. "15 Oca 2027 16:00" (tr) or "15 Jan 2027, 16:00" (en). */
  brussels: string;
  /** The same instant in the viewer's zone, or null when that zone is unknown or identical to Brussels. */
  local: string | null;
}

function localeTag(locale: string): string {
  return locale === 'tr' ? 'tr-TR' : 'en-GB';
}

/**
 * Formats one UTC instant for both the Brussels calendar and the viewer's zone.
 * Pure: the viewer's zone is passed in, so the server and the first client render agree.
 * Returns null for an unparsable value (the caller shows nothing rather than "Invalid Date").
 */
export function formatCallTime(
  iso: string,
  locale: string,
  viewerTimeZone: string | null
): ZonedTimeParts | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const tag = localeTag(locale);
  const options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };
  const brussels = new Intl.DateTimeFormat(tag, { ...options, timeZone: CALL_TIME_ZONE }).format(date);
  const local =
    viewerTimeZone && viewerTimeZone !== CALL_TIME_ZONE
      ? new Intl.DateTimeFormat(tag, { ...options, timeZone: viewerTimeZone }).format(date)
      : null;
  return { brussels, local };
}
