/** Brussels is the zone the funding calls are published and closed in (DB UTC, UI shows both). */
export const CALL_TIME_ZONE = 'Europe/Brussels';

export interface ZonedTimeParts {
  /** The zone the instant is rendered in: the stored zone, or 'UTC' when it is missing or unknown. */
  zone: string;
  /** The instant in `zone`, e.g. "15 Oca 2027 15:00" (tr) or "15 Jan 2027, 15:00" (en). */
  source: string;
  /** The same instant in the viewer's zone, or null when that zone is unknown or identical to `zone`. */
  local: string | null;
}

function localeTag(locale: string): string {
  return locale === 'tr' ? 'tr-TR' : 'en-GB';
}

/**
 * A valid IANA zone name, or 'UTC' when the stored zone is missing or unknown. The screen never
 * guesses a zone: a deadline without a recorded zone is shown in UTC and labelled as such.
 */
export function resolveZone(zone: string | null | undefined): string {
  if (!zone) return 'UTC';
  try {
    Intl.DateTimeFormat('en-GB', { timeZone: zone }).format(0);
    return zone;
  } catch {
    return 'UTC';
  }
}

/**
 * Formats one UTC instant in the zone the record names (its own `deadlineTz`) and, when it differs,
 * in the viewer's zone. Pure: the viewer's zone is passed in, so the server and the first client
 * render agree. Returns null for an unparsable value (the caller shows nothing rather than "Invalid Date").
 */
export function formatCallTime(
  iso: string,
  locale: string,
  zone: string | null,
  viewerTimeZone: string | null
): ZonedTimeParts | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const tag = localeTag(locale);
  const options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };
  const resolved = resolveZone(zone);
  const source = new Intl.DateTimeFormat(tag, { ...options, timeZone: resolved }).format(date);
  const local =
    viewerTimeZone && viewerTimeZone !== resolved
      ? new Intl.DateTimeFormat(tag, { ...options, timeZone: viewerTimeZone }).format(date)
      : null;
  return { zone: resolved, source, local };
}
