import { z } from 'zod';
import { zonedTimeToUtc } from '../../beta/checkin-schedule';
import { BaseTopicSchema } from './common';

/** Normalized Eurostars / EUREKA call. */
export const EurostarsTopicSchema = BaseTopicSchema;
export type EurostarsTopic = z.infer<typeof EurostarsTopicSchema>;

/**
 * Eurostars publishes calls as HTML, not JSON. "Schema drift" for this source is
 * therefore a page that no longer matches any known call pattern.
 *
 * Primary shape (eurekanetwork.org, verified 2026-09-06) is a card:
 *   <span>Deadline 10 September 2026</span> … <a>Eurostars Call 11 for projects …</a>
 */
export const EUROSTARS_CARD_PATTERN =
  /Deadline\s+(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})[\s\S]{0,1500}?Eurostars\s+Call\s+(\d+)/gi;

/** Legacy call-code shapes, kept as a fallback for the older portal markup. */
export const EUROSTARS_CALL_PATTERNS: RegExp[] = [
  /EUROSTARS[-\s](\d{4}[-\s](?:0[1-9]|1[0-2]|A|B))/gi,
  /eurostars\s*call\s*(\d{4}[-\s][\dAB]{2,3})/gi,
  /EUREKA[-\s](\d{4}[-\s][\dAB]{2,3})/gi,
];

const MONTHS = [
  'january','february','march','april','may','june',
  'july','august','september','october','november','december',
];

/** The UTC hour the scraper gives a day-only deadline (parseLongDate). Used to recognise one. */
export const SCRAPED_DAY_ONLY_UTC_HOUR = 17;

/** "10 September 2026" → ISO at 17:00 UTC (a day-only deadline), or null when the month is unknown. */
export function parseLongDate(day: string, month: string, year: string): string | null {
  const m = MONTHS.indexOf(month.toLowerCase());
  if (m < 0) return null;
  const date = new Date(
    `${year}-${String(m + 1).padStart(2, '0')}-${day.padStart(2, '0')}T${String(SCRAPED_DAY_ONLY_UTC_HOUR).padStart(2, '0')}:00:00Z`
  );
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** True when an ISO instant is the scraper's day-only placeholder (`<day>T17:00:00.000Z`). */
export function isScrapedDayOnlyInstant(iso: string): boolean {
  const d = new Date(iso);
  return d.getUTCHours() === SCRAPED_DAY_ONLY_UTC_HOUR && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
}

/** `YYYY-MM-DDTHH:MM`, optional `:00` seconds, then `Z` or a ±HH:MM offset. */
const MANUAL_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::00(?:\.0+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** `+01:00` from a whole-minute offset in minutes east of UTC. */
function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/**
 * Validates a hand-entered instant (NG-652 B-3). The text is read as a Brussels wall-clock time plus
 * the entered offset. It is accepted only when the offset IS the Europe/Brussels offset on that
 * calendar day (so a summer offset on a winter day, or `Z`, is refused), and only for a real day.
 * Returns the UTC instant, or the reason it was refused.
 */
export function checkManualInstant(text: string): { iso: string } | { error: string } {
  const m = MANUAL_INSTANT.exec(text);
  if (!m) return { error: 'needs an explicit date, time and offset, e.g. 2027-03-04T14:00:00+01:00' };
  const [, ys, mos, ds, hs, mis, suffix] = m;
  const year = Number(ys);
  const month = Number(mos);
  const day = Number(ds);
  const hour = Number(hs);
  const minute = Number(mis);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
    return { error: `${ys}-${mos}-${ds} is not a day in the calendar` };
  }
  if (hour > 23 || minute > 59) return { error: 'time out of range' };

  const brussels = zonedTimeToUtc('Europe/Brussels', year, month, day, hour, minute);
  const enteredOffsetMin =
    suffix === 'Z' ? 0 : (suffix!.startsWith('-') ? -1 : 1) * (Number(suffix!.slice(1, 3)) * 60 + Number(suffix!.slice(4, 6)));
  const entered = Date.UTC(year, month - 1, day, hour, minute) - enteredOffsetMin * 60_000;
  if (entered !== brussels.getTime()) {
    const brusselsOffsetMin = (Date.UTC(year, month - 1, day, hour, minute) - brussels.getTime()) / 60_000;
    return {
      error: `offset ${suffix} is not the Europe/Brussels offset on ${ys}-${mos}-${ds} (expected ${formatOffset(brusselsOffsetMin)})`,
    };
  }
  return { iso: brussels.toISOString() };
}

/**
 * One call entered by hand from an official notice (NG-652, option E).
 *
 * The deadline must carry an explicit clock time AND a Brussels-correct offset: the scraper's
 * 17:00Z guess is not allowed here, so a missing hour is a rejected entry, never an invented one.
 * `opensAt` is optional and is never invented: absent means "unknown" (null). `sourceUrl` must be the
 * official page the operator copied the dates from, over https. Unknown fields are rejected.
 */
export const ManualEurostarsCallSchema = z
  .object({
    callNumber: z.number().int().positive(),
    deadlineAt: z.string().superRefine((v, ctx) => {
      const r = checkManualInstant(v);
      if ('error' in r) ctx.addIssue({ code: 'custom', message: `deadlineAt ${r.error}` });
    }),
    opensAt: z
      .string()
      .superRefine((v, ctx) => {
        const r = checkManualInstant(v);
        if ('error' in r) ctx.addIssue({ code: 'custom', message: `opensAt ${r.error}` });
      })
      .optional(),
    sourceUrl: z
      .string()
      .url()
      .refine((u) => u.startsWith('https://'), 'sourceUrl must be https'),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.opensAt === undefined) return;
    const opens = checkManualInstant(v.opensAt);
    const closes = checkManualInstant(v.deadlineAt);
    if ('iso' in opens && 'iso' in closes && Date.parse(opens.iso) >= Date.parse(closes.iso)) {
      ctx.addIssue({ code: 'custom', message: 'opensAt must be before deadlineAt' });
    }
  });
export type ManualEurostarsCall = z.infer<typeof ManualEurostarsCallSchema>;
