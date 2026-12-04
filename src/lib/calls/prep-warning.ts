/**
 * Preparation-time warning (NG-47 / BE-06; şartname §5: "Hazırlık süresi gerçekçi değilse uyarı").
 *
 * Pure: no database, no clock of its own (the caller passes `now`). Reads the deadline the way it
 * is stored (CLAUDE.md rule 10): the UTC instant `at` plus the zone it is published in (`tz`,
 * Topic.deadlines = [{ stage, at, tz }]). Days are calendar days *in that zone*, so a call closing
 * on 2 December 17:00 Brussels is "1 day left" for a user on 1 December in Brussels, whatever the
 * server clock or the UTC date says. A zone the source does not name is never guessed: the count
 * falls back to UTC and the warning reports `deadlineTz: null` (same rule as /api/v1/calls).
 */
import type { CallPrepWarning } from '@/core/contracts/call-detail';

/**
 * Below this many calendar days to the next deadline, preparation is flagged as unrealistic.
 *
 * The şartname (§5 l.90, §12 G0 "riskli başlangıç") asks for the warning but gives no number.
 * 60 days is the value the owner accepted for NG-47 (decision K-588218, option A: 60 days + 1 credit).
 * A Horizon RIA/IA proposal with a consortium is rarely written in under two months. One constant, one place.
 */
export const PREP_WARNING_THRESHOLD_DAYS = 60;

const DAY_MS = 24 * 60 * 60 * 1000;

/** True when `tz` is an IANA zone this runtime knows. */
function isKnownZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Epoch-ms of 00:00 UTC on the calendar date `instant` falls on in `tz`. */
function localDateKey(instant: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(get('year'), get('month') - 1, get('day'));
}

/** Whole calendar days from `now`'s date to `deadline`'s date, both read in `tz`. */
export function calendarDaysUntil(now: Date, deadline: Date, tz: string): number {
  return Math.round((localDateKey(deadline, tz) - localDateKey(now, tz)) / DAY_MS);
}

interface Stage {
  stage: number;
  at: Date;
  tz: string | null;
}

function parseStages(deadlines: unknown): Stage[] {
  if (!Array.isArray(deadlines)) return [];
  const out: Stage[] = [];
  deadlines.forEach((raw, idx) => {
    if (typeof raw !== 'object' || raw === null) return;
    const row = raw as { stage?: unknown; at?: unknown; tz?: unknown };
    if (typeof row.at !== 'string') return;
    const at = new Date(row.at);
    if (Number.isNaN(at.getTime())) return;
    const tz = typeof row.tz === 'string' && row.tz.trim() !== '' && isKnownZone(row.tz.trim()) ? row.tz.trim() : null;
    const stage = typeof row.stage === 'number' && Number.isInteger(row.stage) && row.stage > 0 ? row.stage : idx + 1;
    out.push({ stage, at, tz });
  });
  return out;
}

export interface PrepWarningInput {
  /** Topic.deadlines as stored: [{ stage, at, tz }]; anything malformed is skipped. */
  deadlines: unknown;
  /** Topic.nextDeadlineAt, used only when the stage list has no usable row. */
  nextDeadlineAt: Date | null;
  now: Date;
  thresholdDays?: number;
}

/**
 * The warning for the next upcoming deadline, or null when there is nothing to warn about:
 * enough days left, no deadline recorded, or every deadline already passed (a closed call is a
 * status, not a preparation problem; the screen shows CLOSED for that).
 */
export function computePrepWarning(input: PrepWarningInput): CallPrepWarning | null {
  const threshold = input.thresholdDays ?? PREP_WARNING_THRESHOLD_DAYS;
  const nowMs = input.now.getTime();

  let stages = parseStages(input.deadlines);
  if (stages.length === 0 && input.nextDeadlineAt && !Number.isNaN(input.nextDeadlineAt.getTime())) {
    stages = [{ stage: 1, at: input.nextDeadlineAt, tz: null }];
  }

  const next = stages
    .filter((s) => s.at.getTime() >= nowMs)
    .sort((a, b) => a.at.getTime() - b.at.getTime())[0];
  if (!next) return null;

  const daysLeft = calendarDaysUntil(input.now, next.at, next.tz ?? 'UTC');
  if (daysLeft >= threshold) return null;

  return {
    reason: 'SHORT_PREPARATION',
    daysLeft,
    thresholdDays: threshold,
    deadlineAt: next.at.toISOString(),
    deadlineTz: next.tz,
    stage: next.stage,
  };
}

/** The translator shape both next-intl's `getTranslations('callPrep')` and tests satisfy. */
export type PrepTranslator = (key: 'shortPreparation', values?: Record<string, string | number>) => string;

/**
 * The text for NG-13's `<PrepWarning message={…} />`. The wording lives in messages/*.json under
 * `callPrep.shortPreparation` (ICU plural on `days`); this only picks the key and the values.
 */
export function prepWarningMessage(warning: CallPrepWarning | null, t: PrepTranslator): string | null {
  if (!warning) return null;
  return t('shortPreparation', { days: warning.daysLeft, threshold: warning.thresholdDays, stage: warning.stage });
}
