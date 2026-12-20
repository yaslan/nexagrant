/**
 * What badge an evidence document earns.
 *
 * `Evidence.status` is a real verification column — the schema documents it as
 * `UNVERIFIED | VALID | EXPIRING_SOON | EXPIRED | REJECTED` — but nothing read it.
 * The evidence list computed its badge from `validUntil` alone and fell through to a
 * green tick for everything that had not expired, so a document nobody had checked was
 * shown as verified and valid. That is the same failure as an invented certificate
 * number: a statement on screen that no record backs (CLAUDE.md §7).
 *
 * The decision lives here, as one pure function, so it can be tested without a browser
 * and so the list, the drawer and the health score cannot drift apart.
 */

/**
 * How many days before `validUntil` a verified document turns EXPIRING_SOON.
 * The evidence-expiring job (src/lib/notifications/evidence-expiring.ts) reads
 * the same constant, so the badge and the bell cannot disagree (TASK-MUVR7HQQZVA2Z).
 */
export const EXPIRING_SOON_DAYS = 30;

/**
 * The zone whose calendar decides when a document's last day ends (TASK-MXUX01JCPCHBM).
 *
 * A bare date ("valid until 19.12") is stored as 00:00 UTC of that day. Read as an
 * instant, that is 03:00 on the last day in Türkiye, so the document was shown as
 * EXPIRED from the start of its own last day. The product's users work in Türkiye, so
 * the day ends at local midnight of the next day: 21:00 UTC on the previous calendar
 * day, i.e. valid through 23:59 Istanbul on its last day.
 */
export const EVIDENCE_DAY_TZ = 'Europe/Istanbul';

const DAY_MS = 24 * 3600 * 1000;

/** `YYYY-MM-DD` of `instant` as seen on the wall clock of `timeZone`. */
export function calendarDay(instant: Date, timeZone: string = EVIDENCE_DAY_TZ): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

/**
 * The `validUntil` contract (NG-602).
 *
 * `Evidence.validUntil` stores a calendar day, not an instant: the last day the document
 * is valid, written as 00:00 UTC of that day. Writers go through `validUntilFromInput`;
 * readers go through `validUntilDay`, which gives the day back as `YYYY-MM-DD`. When
 * that day ends is a separate question, answered in EVIDENCE_DAY_TZ by `evidenceBadge`
 * and `expiringSoonWindow` — never by reading the stored value as an instant.
 */

/**
 * The calendar day a stored `validUntil` names. A bare date is stored as UTC midnight
 * of that day, so its UTC date is the day the user typed. Any other stored instant is
 * read on its UTC date too; that keeps one rule for every row already in the database.
 */
export function validUntilDay(validUntil: Date): string {
  return validUntil.toISOString().slice(0, 10);
}

/**
 * The one way a writer turns user input into a stored `validUntil`: 00:00 UTC of the
 * named day. A `YYYY-MM-DD` (what `<input type="date">` sends) is taken as that day,
 * whatever the server's own zone; a longer ISO string keeps its leading day. Anything
 * else is parsed as before and cut to its UTC day. Empty input is "no expiry" (null).
 * Unparseable input stays an Invalid Date, so the save fails as it always did instead
 * of silently dropping the user's date.
 */
export function validUntilFromInput(input: string | null | undefined): Date | null {
  const value = typeof input === 'string' ? input.trim() : '';
  if (!value) return null;
  const day = /^(\d{4}-\d{2}-\d{2})(?:$|T)/.exec(value)?.[1];
  if (day) return new Date(`${day}T00:00:00Z`);
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return parsed;
  return new Date(`${validUntilDay(parsed)}T00:00:00Z`);
}

/** Whole days from calendar day `from` to calendar day `to` (both `YYYY-MM-DD`). */
function dayCount(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/**
 * The stored `validUntil` range a document must fall in to be EXPIRING_SOON at `now`:
 * `from` is UTC midnight of today's calendar day, `to` is exclusive and is UTC midnight
 * of the day after the warning window. The notification job queries with this window,
 * so its scan and the badge cover the same documents.
 */
export function expiringSoonWindow(now: Date = new Date()): { from: Date; to: Date } {
  const today = calendarDay(now);
  const from = new Date(`${today}T00:00:00Z`);
  const to = new Date(from.getTime() + (EXPIRING_SOON_DAYS + 1) * DAY_MS);
  return { from, to };
}

/** The states in which a document has actually passed verification. */
export const VERIFIED_STATUSES: ReadonlySet<string> = new Set(['VALID', 'EXPIRING_SOON']);

export type EvidenceBadgeKind =
  | 'EXPIRED'
  | 'REJECTED'
  | 'UNVERIFIED'
  | 'EXPIRING_SOON'
  | 'VALID';

export interface EvidenceBadge {
  kind: EvidenceBadgeKind;
  /** Only set for EXPIRING_SOON. */
  daysLeft?: number;
}

export interface EvidenceStatusInput {
  status?: string | null;
  validUntil?: Date | string | null;
}

/**
 * True only when the record positively states that the document passed verification.
 *
 * A missing or unrecognised status is *not* verified. The default has to fall that way:
 * treating "we do not know" as "verified" is exactly the bug being fixed here.
 */
export function isVerifiedStatus(status?: string | null): boolean {
  return status !== null && status !== undefined && VERIFIED_STATUSES.has(status);
}

/**
 * Decide the badge for one document.
 *
 * Order matters. Expiry is a fact carried by the date column, so it outranks the
 * verification state — an expired certificate is expired whether or not anyone checked
 * it. A refusal (`REJECTED`) is reported as a refusal rather than folded into
 * "unverified", because the two mean different things to the user. Everything that is
 * not positively verified is `UNVERIFIED`, and only a verified document can reach the
 * two green outcomes.
 */
export function evidenceBadge(
  item: EvidenceStatusInput,
  now: Date = new Date(),
): EvidenceBadge {
  const expiry = item.validUntil ? new Date(item.validUntil) : null;
  const hasExpiry = expiry !== null && !Number.isNaN(expiry.getTime());

  // Calendar days, not instants: the document is valid through the end of its last day
  // in EVIDENCE_DAY_TZ. daysLeft is 0 on that last day, negative once the day is over.
  const daysLeft = expiry !== null && hasExpiry
    ? dayCount(calendarDay(now), validUntilDay(expiry))
    : Number.POSITIVE_INFINITY;

  if (item.status === 'EXPIRED' || daysLeft < 0) {
    return { kind: 'EXPIRED' };
  }

  if (item.status === 'REJECTED') {
    return { kind: 'REJECTED' };
  }

  if (!isVerifiedStatus(item.status)) {
    return { kind: 'UNVERIFIED' };
  }

  if (daysLeft <= EXPIRING_SOON_DAYS) {
    return { kind: 'EXPIRING_SOON', daysLeft };
  }

  return { kind: 'VALID' };
}

/**
 * The badge the evidence screen paints (NG-603 R-1, owner decision A, 20.12.2026).
 *
 * Same as `evidenceBadge`, except that a verified status nobody is on record for
 * (`verifiedAt` empty) is shown as UNVERIFIED. Such a row is a legacy `VALID` left by the
 * old column default: the drawer already says "nobody has verified this yet" and the
 * health score's core documents ignore it (evidence-health.ts), so a green "Valid" badge
 * next to that sentence contradicted both. Display only: `evidenceBadge` itself, and with
 * it the health score's validity ratio and the expiring-document bell, is unchanged.
 */
export function evidenceDisplayBadge(
  item: EvidenceStatusInput & { verifiedAt?: Date | string | null },
  now: Date = new Date(),
): EvidenceBadge {
  const badge = evidenceBadge(item, now);
  if ((badge.kind === 'VALID' || badge.kind === 'EXPIRING_SOON') && !item.verifiedAt) {
    return { kind: 'UNVERIFIED' };
  }
  return badge;
}
