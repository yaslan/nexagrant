import { randomUUID } from 'crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma, withTenant, type TenantTx } from '@/lib/db';
import { CALL_CLOSE_TZ, brusselsDeadlineToIso, verifiedCloseFor } from '@/lib/call-deadline-time';
import { errorMessage } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { dispatchNotification } from '@/lib/notifications/preferences';
import { ALERT_DEDUPE_KEY_KEY, recordAlert, resolveAlerts } from '@/lib/observability/system-alert';

/**
 * NG-48 (BE-07, spec §17.3) — a call changed: record it, and send every linked opportunity's G0
 * decision back to re-approval.
 *
 * Two halves:
 *   1. Pure: {@link diffTopic} compares what the sync is about to write with what the topic holds,
 *      field by field; {@link planTopicChange} turns a non-empty diff into one `Topic.changeLog`
 *      entry. The sync writes the log in the SAME update as the new values, so a recorded change
 *      and the data it describes cannot disagree.
 *   2. Fan-out: {@link propagateCallChanges} runs once per sync, after the topics are written. Per
 *      live tenant, inside that tenant's scope, it finds the opportunities linked to a changed
 *      topic, sets `g0ReapprovalRequiredAt` / `g0ReapprovalChangeId` and dispatches one
 *      CALL_CHANGED notification per recipient (the user's §13 preference decides panel / e-mail).
 *
 * Only material fields are tracked ({@link TRACKED_TOPIC_FIELDS}): what decides whether and how
 * to apply. Text that is re-worded upstream every night (description, keywords) would flood the log.
 */

export const TRACKED_TOPIC_FIELDS = [
  'title',
  'status',
  'deadlines',
  'budgetPerProjectCents',
  'numProjects',
  'typeOfAction',
  'isLumpSum',
  'isTwoStage',
  'eligibility',
] as const;

export type TrackedTopicField = (typeof TRACKED_TOPIC_FIELDS)[number];

export function isTrackedTopicField(value: unknown): value is TrackedTopicField {
  return typeof value === 'string' && (TRACKED_TOPIC_FIELDS as readonly string[]).includes(value);
}

/** At most this many entries stay on a topic; the oldest fall off. */
export const CALL_CHANGE_LOG_MAX = 50;

/** Opportunity statuses still being worked on: only these are sent back to G0. */
export const REAPPROVAL_STATUSES = ['ACTIVE', 'ABOVE_THRESHOLD'] as const;

export type ChangeValue = string | number | boolean | null | ChangeValue[] | { [key: string]: ChangeValue };

export interface CallFieldChange {
  field: TrackedTopicField;
  from: ChangeValue;
  to: ChangeValue;
}

/** One `Topic.changeLog` entry. */
export interface CallChangeRecord {
  id: string;
  /** UTC ISO instant the sync saw the change. */
  at: string;
  /** IANA zone the record names for `at`: the call's deadline zone, else 'UTC'. Never absent. */
  tz: string;
  /** Who changed it: `sync:<source>` for the K1 / TR agency sync. */
  actor: string;
  fields: CallFieldChange[];
}

/** Values of the tracked fields; `undefined` = "not supplied by this write" (left unchanged). */
export type TopicSnapshot = { [K in TrackedTopicField]?: unknown };

function canonical(value: unknown): ChangeValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object') {
    const out: { [key: string]: ChangeValue } = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonical(v);
    }
    return out;
  }
  return null;
}

function isoOrRaw(value: unknown): ChangeValue {
  if (typeof value !== 'string') return canonical(value);
  const t = Date.parse(value);
  return Number.isNaN(t) ? value : new Date(t).toISOString();
}

/** Deadlines as `[{ stage, at (UTC ISO), tz }]`, ordered by stage then instant. */
function normalizeDeadlines(value: unknown): ChangeValue {
  if (!Array.isArray(value)) return [];
  const rows = value
    .filter((d): d is Record<string, unknown> => !!d && typeof d === 'object' && !Array.isArray(d))
    .map((d) => ({
      stage: typeof d.stage === 'number' ? d.stage : null,
      at: isoOrRaw(d.at),
      tz: typeof d.tz === 'string' && d.tz !== '' ? d.tz : null,
    }));
  rows.sort((a, b) => (a.stage ?? 0) - (b.stage ?? 0) || String(a.at).localeCompare(String(b.at)));
  return rows;
}

function normalize(field: TrackedTopicField, value: unknown): ChangeValue {
  switch (field) {
    case 'deadlines':
      return normalizeDeadlines(value);
    case 'title':
    case 'typeOfAction':
    case 'status':
      return typeof value === 'string' && value.trim() !== '' ? value : null;
    case 'isLumpSum':
    case 'isTwoStage':
      return value === true;
    case 'eligibility':
      return value && typeof value === 'object' ? canonical(value) : {};
    default:
      return canonical(value);
  }
}

/** The old wrong instant of a day-only deadline: `<day>T17:00:00.000Z` (17:00 UTC, not Brussels). */
const LEGACY_CLOSE_AT = /^(\d{4}-\d{2}-\d{2})T17:00:00\.000Z$/;

function isPlainRow(value: ChangeValue | undefined): value is { [key: string]: ChangeValue } {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * NG-644 B-1 — the one pattern the close-hour fix alone produces on an existing topic: each stored
 * stage is the old `<day>T17:00:00.000Z` tagged Brussels, and each new stage is
 * `brusselsDeadlineToIso(<day>)` for the same day, same stages in the same order. The first K1 run
 * after the fix would otherwise record every call as changed and send its linked opportunities back
 * to G0. Nothing wider: another day, another hour, another zone or another stage count is a change.
 */
function isLegacyCloseHourFix(from: ChangeValue, to: ChangeValue, identifier?: string): boolean {
  if (!Array.isArray(from) || !Array.isArray(to) || from.length === 0 || from.length !== to.length) return false;
  for (let i = 0; i < from.length; i += 1) {
    const f = from[i];
    const t = to[i];
    if (!isPlainRow(f) || !isPlainRow(t)) return false;
    if (f.stage !== t.stage) return false;
    const legacy = typeof f.at === 'string' ? LEGACY_CLOSE_AT.exec(f.at) : null;
    if (!legacy) return false;
    const day = legacy[1]!;
    // NG-644: the Brussels close hour (17:00 Brussels) for a day-only deadline.
    const toBrusselsHour =
      f.tz === CALL_CLOSE_TZ && t.tz === CALL_CLOSE_TZ && t.at === brusselsDeadlineToIso(day);
    // NG-647: the closing time the call text states for that day (EUROSTARS-CALL-11 14:00 Brussels,
    // TUBITAK-1709 23:59 Türkiye). Only that call and that day; the zone must be the one the text names.
    const verified = identifier ? verifiedCloseFor(identifier, day) : null;
    const toVerifiedHour =
      verified !== null && f.tz === verified.tz && t.tz === verified.tz && t.at === verified.at;
    if (!toBrusselsHour && !toVerifiedHour) return false;
  }
  return true;
}

/**
 * The tracked fields whose value changes when `after` is written over `before`. A field absent
 * from `after` (undefined) is not written, so it is not a change. Values are compared in canonical
 * form: key order, `Date` vs ISO string and bigint vs string do not count as changes.
 *
 * The write itself is not affected: the sync still writes the new deadline to the topic row; only
 * the change record and the fan-out for that legacy-to-Brussels pattern are skipped
 * ({@link isLegacyCloseHourFix}).
 */
export function diffTopic(before: TopicSnapshot, after: TopicSnapshot, identifier?: string): CallFieldChange[] {
  const out: CallFieldChange[] = [];
  for (const field of TRACKED_TOPIC_FIELDS) {
    if (after[field] === undefined) continue;
    const from = normalize(field, before[field]);
    const to = normalize(field, after[field]);
    if (JSON.stringify(from) === JSON.stringify(to)) continue;
    if (field === 'deadlines' && isLegacyCloseHourFix(from, to, identifier)) continue;
    out.push({ field, from, to });
  }
  return out;
}

export function isIanaZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The zone a change record names: the first deadline's zone (the call's own), else 'UTC'. */
export function changeTz(deadlines: unknown): string {
  if (Array.isArray(deadlines)) {
    for (const d of deadlines) {
      const tz = d && typeof d === 'object' ? (d as Record<string, unknown>).tz : undefined;
      if (typeof tz === 'string' && tz !== '' && isIanaZone(tz)) return tz;
    }
  }
  return 'UTC';
}

export function buildChangeEntry(input: {
  fields: CallFieldChange[];
  at: Date;
  tz: string;
  actor: string;
  id?: string;
}): CallChangeRecord {
  return {
    id: input.id ?? randomUUID(),
    at: input.at.toISOString(),
    tz: isIanaZone(input.tz) ? input.tz : 'UTC',
    actor: input.actor,
    fields: input.fields,
  };
}

function isRecord(value: unknown): value is CallChangeRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === 'string' && typeof v.at === 'string' && typeof v.actor === 'string' && Array.isArray(v.fields);
}

/** The stored log, read defensively: a malformed entry is skipped, never thrown on. */
export function readChangeLog(value: unknown): CallChangeRecord[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .map((r) => ({
      ...r,
      tz: typeof r.tz === 'string' && r.tz !== '' && isIanaZone(r.tz) ? r.tz : 'UTC',
      fields: r.fields.filter((f) => !!f && typeof f === 'object' && isTrackedTopicField(f.field)),
    }));
}

export function appendChangeLog(
  existing: unknown,
  entry: CallChangeRecord,
  max: number = CALL_CHANGE_LOG_MAX
): CallChangeRecord[] {
  return [...readChangeLog(existing), entry].slice(-max);
}

/** The tracked fields plus the log, as the sync selects them before writing. */
export const TOPIC_CHANGE_SELECT = {
  id: true,
  identifier: true,
  changeLog: true,
  title: true,
  status: true,
  deadlines: true,
  budgetPerProjectCents: true,
  numProjects: true,
  typeOfAction: true,
  isLumpSum: true,
  isTwoStage: true,
  eligibility: true,
} as const satisfies Prisma.TopicSelect;

export type TopicChangeRow = Prisma.TopicGetPayload<{ select: typeof TOPIC_CHANGE_SELECT }>;

/** A change the fan-out must carry to the linked opportunities. */
export interface TopicChangeEvent {
  topicId: string;
  identifier: string;
  changeId: string;
  fields: TrackedTopicField[];
  /**
   * Set on an event re-derived from the stored log ({@link loadReplayEvents}, NG-417 K3-3): the
   * entry's UTC ISO instant. Such an event skips an opportunity that was created after the change
   * or whose G0 passed at or after it: that change is already handled, so a replay must not send
   * it back to re-approval a second time.
   */
  at?: string;
}

/**
 * NG-417 K3-3 — how far back each sync re-derives change events from `Topic.changeLog`. K1 runs
 * daily (02:00 UTC) and a TR agency source at least daily, so 72 h covers a fan-out lost in one run
 * plus two more failed or skipped runs (a weekend outage) and is still small: every topic, one
 * jsonb scan, and only entries inside the window are carried. A change older than that stays in
 * the standing `<source>:call-change-fanout-failed` alert.
 */
export const CALL_CHANGE_REPLAY_HOURS = 72;

/**
 * NG-419 — the Turkish capitals that are folded to lowercase in a topic match, as one pair of
 * equal-length strings: position i of FROM becomes position i of TO. ONE source for both sides of
 * the match: the SQL fold (`translate`, bound as parameters in {@link propagateInTenant}) and
 * {@link topicMatchKey} in JS. They cannot drift apart.
 *
 * Why not the collation: under COLLATE "C" PostgreSQL lower() folds ASCII only, so `Ş`/`Ğ`/`Ç`/`Ö`/`Ü`
 * and `İ` survive it. The old `mode: 'insensitive'` folded them only under a UTF-8 locale.
 * `İ` → `i` (not `i` + U+0307 as JS toLowerCase gives). The dotless `ı` is NOT mapped to `i`: the old
 * insensitive match did not map it either (checked on en_US.utf8), so that behavior is unchanged.
 */
export const TOPIC_FOLD_FROM = 'İŞĞÜÖÇ';
export const TOPIC_FOLD_TO = 'işğüöç';

const TOPIC_FOLD_MAP: ReadonlyMap<string, string> = new Map(
  [...TOPIC_FOLD_FROM].map((from, i) => [from, [...TOPIC_FOLD_TO][i] ?? from] as const)
);

/**
 * The opportunity side of a topic match: Topic.id or portal identifier, compared case-insensitively
 * (K3-4). The fold is the same one the SQL applies: the Turkish map above, then ASCII lowercase
 * (`lower()` under "C" is ASCII-only, so the JS side does not lowercase other non-ASCII letters).
 */
export function topicMatchKey(value: string): string {
  let mapped = '';
  for (const ch of value.trim()) mapped += TOPIC_FOLD_MAP.get(ch) ?? ch;
  return mapped.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * Change events re-derived from every topic's log entries at or after `since`, oldest first. A
 * fan-out that failed or never ran (the process died after the topic write) is carried again by the
 * next sync this way; the notification dedupeKey `call-changed:<opp>:<changeId>` keeps it to one.
 */
export async function loadReplayEvents(
  db: Pick<PrismaClient, '$queryRaw'>,
  since: Date
): Promise<TopicChangeEvent[]> {
  const sinceIso = since.toISOString();
  // `at` is always `Date#toISOString()` (buildChangeEntry), so the text comparison is chronological.
  const rows = await db.$queryRaw<Array<{ id: string; identifier: string; changeLog: unknown }>>`
    SELECT "id", "identifier", "changeLog" FROM "Topic"
    WHERE jsonb_typeof("changeLog") = 'array'
      AND EXISTS (SELECT 1 FROM jsonb_array_elements("changeLog") AS e WHERE e->>'at' >= ${sinceIso})`;
  const out: TopicChangeEvent[] = [];
  for (const row of rows) {
    for (const r of readChangeLog(row.changeLog)) {
      const t = Date.parse(r.at);
      if (Number.isNaN(t) || t < since.getTime() || r.fields.length === 0) continue;
      out.push({
        topicId: row.id,
        identifier: row.identifier,
        changeId: r.id,
        fields: r.fields.map((f) => f.field),
        at: new Date(t).toISOString(),
      });
    }
  }
  return out.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '') || a.changeId.localeCompare(b.changeId));
}

/**
 * Replayed events first (oldest first), this run's after, one per changeId (this run's wins). The
 * fan-out keeps the last event per topic, so the newest change of a topic is the one applied.
 */
export function mergeChangeEvents(
  replayed: readonly TopicChangeEvent[],
  current: readonly TopicChangeEvent[]
): TopicChangeEvent[] {
  const currentIds = new Set(current.map((e) => e.changeId));
  return [...replayed.filter((e) => !currentIds.has(e.changeId)), ...current];
}

/**
 * The log entry a sync must append for an existing topic when a tracked field changes, nothing
 * otherwise. The entry is written with {@link writeTopicWithChange} (an atomic append, NG-417
 * K3-5), never by rewriting the array read here. `event` is what to hand {@link propagateCallChanges}.
 */
export function planTopicChange(
  existing: TopicChangeRow,
  after: TopicSnapshot,
  options: { actor: string; now?: Date }
): { entry: CallChangeRecord | null; event: TopicChangeEvent | null } {
  const fields = diffTopic(existing, after, existing.identifier);
  if (fields.length === 0) return { entry: null, event: null };
  const entry = buildChangeEntry({
    fields,
    at: options.now ?? new Date(),
    tz: changeTz(after.deadlines ?? existing.deadlines),
    actor: options.actor,
  });
  return {
    entry,
    event: { topicId: existing.id, identifier: existing.identifier, changeId: entry.id, fields: fields.map((f) => f.field) },
  };
}

/** The client a sync writes topics with (the K1 / TR agency jobs use the shared `prisma`). */
export type ChangeLogWriter = Pick<PrismaClient, '$transaction' | '$executeRaw'>;

/**
 * NG-417 K3-5 — appends one entry to `Topic.changeLog` in a single statement and keeps the newest
 * {@link CALL_CHANGE_LOG_MAX}. The new array is computed from the row's current value inside the
 * UPDATE, so two syncs (K1 and a TR agency) writing the same topic at once both keep their entry:
 * the second UPDATE waits for the first row lock and re-reads the committed array. A value that is
 * not an array (never written by this code) is treated as empty, as {@link readChangeLog} does.
 */
export function appendChangeLogEntry(
  db: Pick<PrismaClient, '$executeRaw'>,
  topicId: string,
  entry: CallChangeRecord,
  max: number = CALL_CHANGE_LOG_MAX
) {
  const json = JSON.stringify(entry);
  return db.$executeRaw`
    UPDATE "Topic" SET "changeLog" = (
      SELECT COALESCE(jsonb_agg(kept.e ORDER BY kept.ord), '[]'::jsonb)
      FROM (
        SELECT all_entries.e, all_entries.ord
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof("changeLog") = 'array' THEN "changeLog" ELSE '[]'::jsonb END
            || jsonb_build_array(${json}::jsonb)
        ) WITH ORDINALITY AS all_entries(e, ord)
        ORDER BY all_entries.ord DESC
        LIMIT ${max}
      ) AS kept
    )
    WHERE "id" = ${topicId}`;
}

/**
 * The sync's topic write plus its change entry, in one transaction: a recorded change and the data
 * it describes cannot disagree (spec §17.3), and the entry is appended, not rewritten (K3-5).
 */
export async function writeTopicWithChange(
  db: ChangeLogWriter,
  write: Prisma.PrismaPromise<unknown>,
  topicId: string,
  entry: CallChangeRecord | null
): Promise<void> {
  if (!entry) {
    await write;
    return;
  }
  await db.$transaction([write, appendChangeLogEntry(db, topicId, entry)]);
}

export function callChangedDedupeKey(opportunityId: string, changeId: string): string {
  return `call-changed:${opportunityId}:${changeId}`;
}

export interface PropagationResult {
  tenants: number;
  tenantsFailed: number;
  /** Opportunities flagged (or flagged again) for G0 re-approval. */
  opportunitiesFlagged: number;
  /** Recipients reached on at least one channel; a repeat with the same dedupeKey is not counted. */
  notificationsDispatched: number;
  opportunitiesWithoutRecipient: number;
  errors: Array<{ scope: 'tenant'; tenantId: string; reason: string }>;
}

type TenantRunner = <T>(tenantId: string, callback: (tx: TenantTx) => Promise<T>) => Promise<T>;

async function liveMemberIds(tx: TenantTx, tenantId: string, userIds: string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const rows = await tx.membership.findMany({
    where: { tenantId, userId: { in: userIds }, user: { deletedAt: null, deletionRequestedAt: null } },
    select: { userId: true },
  });
  return new Set(rows.map((r) => r.userId));
}

async function tenantOwnerIds(tx: TenantTx, tenantId: string): Promise<string[]> {
  const rows = await tx.membership.findMany({
    where: { tenantId, role: 'TENANT_OWNER', user: { deletedAt: null, deletionRequestedAt: null } },
    select: { userId: true },
    orderBy: { userId: 'asc' },
  });
  return rows.map((r) => r.userId);
}

/**
 * NG-418 K3-b — the event an opportunity's reference names. Two topics may differ only in case
 * (`ABC`, `abc`) and both change in one run; they share a case-folded key. A topic whose id or
 * identifier equals the reference as written wins; only without one is the case-folded match used,
 * and then the topic with the lowest identifier (code-point order), so the pick is stable and one
 * topic's changeId never travels under another topic's name. Of the chosen topic's events the newest
 * one is applied (K3-1): by its `at` instant; this run's change, which has no `at`, is the newest.
 * The list order is not relied on, so an out-of-order list gives the same answer.
 */
function changeRank(e: TopicChangeEvent): number {
  if (!e.at) return Number.POSITIVE_INFINITY;
  const t = Date.parse(e.at);
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

function newestChange(events: readonly TopicChangeEvent[]): TopicChangeEvent | undefined {
  let best: TopicChangeEvent | undefined;
  for (const e of events) {
    if (!best || changeRank(e) >= changeRank(best)) best = e;
  }
  return best;
}

function eventForRef(byKey: ReadonlyMap<string, readonly TopicChangeEvent[]>, rawRef: string): TopicChangeEvent | undefined {
  const candidates = byKey.get(topicMatchKey(rawRef));
  if (!candidates || candidates.length === 0) return undefined;
  const ref = rawRef.trim();
  const exact = candidates.filter((e) => e.topicId === ref || e.identifier === ref);
  if (exact.length > 0) return newestChange(exact);
  const lowest = [...candidates].sort((a, b) => (a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0))[0]!;
  return newestChange(candidates.filter((e) => e.topicId === lowest.topicId));
}

/**
 * One tenant: flag its linked opportunities and notify. Exported for a test that drives it on a
 * real tenant transaction.
 *
 * `Opportunity.topicId` holds a Topic.id or the portal identifier (g0-compute.ts), so both are
 * matched. Recipient: the opportunity's owner while a live member, else every TENANT_OWNER (the
 * evidence-expiring rule), so no change goes unannounced. `g0ReapprovalRequiredAt` keeps the first
 * pending change's time; `g0ReapprovalChangeId` names the latest.
 */
export async function propagateInTenant(
  tx: TenantTx,
  tenantId: string,
  events: readonly TopicChangeEvent[],
  now: Date
): Promise<Pick<PropagationResult, 'opportunitiesFlagged' | 'notificationsDispatched' | 'opportunitiesWithoutRecipient'>> {
  const counts = { opportunitiesFlagged: 0, notificationsDispatched: 0, opportunitiesWithoutRecipient: 0 };
  if (events.length === 0) return counts;
  // K3-4: a portal identifier typed in another case still names the topic.
  const byKey = new Map<string, TopicChangeEvent[]>();
  for (const e of events) {
    for (const key of new Set([topicMatchKey(e.topicId), topicMatchKey(e.identifier)])) {
      const list = byKey.get(key);
      if (list) list.push(e);
      else byKey.set(key, [e]);
    }
  }
  const rawTopicRefs = [...new Set(events.flatMap((e) => [e.topicId.trim(), e.identifier.trim()]))];
  // NG-419 K3-3: `mode: 'insensitive'` is PostgreSQL lower(), which depends on the column collation,
  // so the match is done in SQL with the collation pinned to "C" and the Turkish capitals folded
  // first with the same map as {@link topicMatchKey} (TOPIC_FOLD_FROM/TO, bound as parameters).
  // Exact spellings are still matched by equality, so no collation is needed for them.
  const foldKeys = [...new Set(rawTopicRefs.map(topicMatchKey))];
  const folded = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id" FROM "Opportunity"
    WHERE "tenantId" = ${tenantId} AND "deletedAt" IS NULL
      AND lower(translate("topicId" COLLATE "C", ${TOPIC_FOLD_FROM}, ${TOPIC_FOLD_TO})) IN (${Prisma.join(foldKeys)})`);
  const opps = await tx.opportunity.findMany({
    where: {
      tenantId,
      deletedAt: null,
      status: { in: [...REAPPROVAL_STATUSES] },
      OR: [{ topicId: { in: rawTopicRefs } }, { id: { in: folded.map((r) => r.id) } }],
    },
    select: { id: true, topicId: true, ownerId: true, workspaceId: true, g0ReapprovalRequiredAt: true, createdAt: true },
    orderBy: { id: 'asc' },
  });
  if (opps.length === 0) return counts;

  // K3-3: a replayed change is already handled for an opportunity whose G0 passed at or after it.
  const replayStarts = events.flatMap((e) => (e.at ? [Date.parse(e.at)] : [])).filter((t) => !Number.isNaN(t));
  const lastG0Pass = new Map<string, number>();
  if (replayStarts.length > 0) {
    const passes = await tx.gateDecision.findMany({
      where: {
        tenantId,
        opportunityId: { in: opps.map((o) => o.id) },
        gate: 'G0',
        passed: true,
        deletedAt: null,
        decidedAt: { gte: new Date(Math.min(...replayStarts)) },
      },
      select: { opportunityId: true, decidedAt: true },
    });
    for (const p of passes) {
      const t = p.decidedAt.getTime();
      if (t > (lastG0Pass.get(p.opportunityId) ?? -Infinity)) lastG0Pass.set(p.opportunityId, t);
    }
  }

  const members = await liveMemberIds(tx, tenantId, [
    ...new Set(opps.map((o) => o.ownerId).filter((id): id is string => !!id)),
  ]);
  let owners: string[] | null = null;

  for (const opp of opps) {
    const event = opp.topicId ? eventForRef(byKey, opp.topicId) : undefined;
    if (!event) continue;
    if (event.at) {
      const at = Date.parse(event.at);
      if (opp.createdAt.getTime() > at) continue;
      if ((lastG0Pass.get(opp.id) ?? -Infinity) >= at) continue;
    }
    await tx.opportunity.updateMany({
      where: { id: opp.id, tenantId: tenantId },
      data: {
        g0ReapprovalRequiredAt: opp.g0ReapprovalRequiredAt ?? now,
        g0ReapprovalChangeId: event.changeId,
      },
    });
    counts.opportunitiesFlagged++;

    let recipients: string[];
    if (opp.ownerId && members.has(opp.ownerId)) {
      recipients = [opp.ownerId];
    } else {
      owners ??= await tenantOwnerIds(tx, tenantId);
      recipients = owners;
    }
    if (recipients.length === 0) {
      counts.opportunitiesWithoutRecipient++;
      continue;
    }
    for (const userId of recipients) {
      const r = await dispatchNotification(tx, {
        tenantId,
        userId,
        type: 'CALL_CHANGED',
        workspaceId: opp.workspaceId,
        // Ids and field codes only (ADR-0011 §3.1); the text is rendered from them.
        payload: {
          opportunityId: opp.id,
          topicIdentifier: event.identifier,
          changeId: event.changeId,
          fields: event.fields.join(','),
        },
        dedupeKey: callChangedDedupeKey(opp.id, event.changeId),
      });
      if (r.panel || r.email) counts.notificationsDispatched++;
    }
  }
  return counts;
}

/**
 * The sync's fan-out over every live tenant (or `tenantIds`). One tenant failing is counted and
 * reported; it does not stop the others. Re-running with the same events writes no second
 * notification (dedupeKey) and leaves the flags as they are.
 */
export async function propagateCallChanges(
  events: readonly TopicChangeEvent[],
  options: { now?: Date; pageSize?: number; runTenant?: TenantRunner; tenantIds?: readonly string[] } = {}
): Promise<PropagationResult> {
  const out: PropagationResult = {
    tenants: 0,
    tenantsFailed: 0,
    opportunitiesFlagged: 0,
    notificationsDispatched: 0,
    opportunitiesWithoutRecipient: 0,
    errors: [],
  };
  if (events.length === 0) return out;
  const now = options.now ?? new Date();
  const pageSize = options.pageSize ?? 500;
  const runTenant: TenantRunner = options.runTenant ?? ((id, cb) => withTenant(id, cb));

  // `Tenant` carries no tenant_isolation policy (prisma/rls.sql), so the list is readable here;
  // every row read after it goes through the tenant's own scope.
  let cursor = '';
  for (;;) {
    const tenants = await prisma.tenant.findMany({
      where: {
        deletedAt: null,
        id: options.tenantIds ? { in: [...options.tenantIds], gt: cursor } : { gt: cursor },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: pageSize,
    });
    for (const { id: tenantId } of tenants) {
      out.tenants++;
      try {
        const c = await runTenant(tenantId, (tx) => propagateInTenant(tx, tenantId, events, now));
        out.opportunitiesFlagged += c.opportunitiesFlagged;
        out.notificationsDispatched += c.notificationsDispatched;
        out.opportunitiesWithoutRecipient += c.opportunitiesWithoutRecipient;
      } catch (error) {
        out.tenantsFailed++;
        out.errors.push({ scope: 'tenant', tenantId, reason: errorMessage(error) });
      }
    }
    if (tenants.length < pageSize) break;
    cursor = tenants[tenants.length - 1]!.id;
  }
  return out;
}

/** What a sync reports about its call changes (K1DailyCallsOutput.callChanges, PersistResult.callChanges). */
export interface CallChangeSummary {
  topics: number;
  opportunitiesFlagged: number;
  notificationsDispatched: number;
  tenantsFailed: number;
  /** The fan-out threw before finishing (alerted under `<source>:call-change-fanout-failed`). */
  fanoutFailed: boolean;
  /** Earlier changes re-derived from Topic.changeLog and carried again (NG-417 K3-3). */
  replayed: number;
}

/**
 * NG-418 K3-a — a sync alerts when no fan-out has succeeded for this long. Below
 * {@link CALL_CHANGE_REPLAY_HOURS} on purpose: a change written at the start of a failing streak is
 * still inside the replay window when the alert goes up, so fixing the cause still carries it.
 * NG-419 — 36 h, not 48: the sync runs daily at 02:00 UTC, so with 48 the check at T0+48 (exactly
 * on the threshold, `<=`) stayed silent and the first alert came at T0+72. At 36 it fires on the
 * T0+48 run.
 */
export const CALL_CHANGE_STALE_HOURS = 36;

/** `SystemAlert.source` of the heartbeat row and of the stale alert. */
export const FANOUT_HEARTBEAT_SOURCE = 'call-changes';
/** `meta.heartbeat` of the heartbeat row; one row for all syncs (the replay covers every topic). */
export const FANOUT_HEARTBEAT_KEY = 'call-change-fanout';

/** Where the time of the last successful fan-out is kept. */
export interface FanoutHeartbeat {
  /** Names the row; the stale alert's dedupeKey is derived from it. */
  key: string;
  lastOk(): Promise<Date | null>;
  markOk(at: Date): Promise<void>;
}

type HeartbeatDb = { systemAlert: Pick<PrismaClient['systemAlert'], 'findMany' | 'updateMany' | 'create'> };

/**
 * NG-418 K2-1 — the instant of the last successful fan-out, read from `meta.lastOkAt` (ISO). It is
 * kept in `meta`, not in `resolvedAt`: an admin "reopen" or "resolve" writes `resolvedAt` and must
 * not be able to make a failing streak look like a recent success. A row written before this rule
 * has no `meta.lastOkAt`; its `resolvedAt` is taken once as the instant (the next success rewrites it).
 */
function heartbeatInstant(meta: unknown, resolvedAt: Date | null): Date | null {
  const raw = meta && typeof meta === 'object' ? (meta as Record<string, unknown>).lastOkAt : undefined;
  if (typeof raw === 'string') {
    const t = new Date(raw);
    if (!Number.isNaN(t.getTime())) return t;
  }
  return resolvedAt;
}

/**
 * The heartbeat as one `SystemAlert` row (level `info`, source {@link FANOUT_HEARTBEAT_SOURCE},
 * `meta.heartbeat = key`, `meta.lastOkAt` = time of the last successful fan-out). `resolvedAt` is
 * set to the same instant on every success so the row reads as resolved, but it is no longer the
 * source of the time: see {@link heartbeatInstant}. Resolved, it is never an open alert, never a
 * dedupe candidate of `recordAlert` and not counted by `pnpm alerts:check` (no `meta.tenantId`). No
 * new table: `SystemAlert` is system-wide, has no RLS and the app role may write it. Any sync's
 * success counts, because each one replays every topic.
 */
export function systemAlertHeartbeat(db: HeartbeatDb = prisma, key: string = FANOUT_HEARTBEAT_KEY): FanoutHeartbeat {
  // An empty key would drop out of the JSON filter and the update below would stamp every call-changes row.
  if (!key) throw new RangeError('systemAlertHeartbeat: key is required');
  const where = { source: FANOUT_HEARTBEAT_SOURCE, meta: { path: ['heartbeat'], equals: key } };
  async function newest(): Promise<Date | null> {
    const rows = await db.systemAlert.findMany({ where, select: { meta: true, resolvedAt: true } });
    let last: Date | null = null;
    for (const row of rows) {
      const t = heartbeatInstant(row.meta, row.resolvedAt);
      if (t && (!last || t.getTime() > last.getTime())) last = t;
    }
    return last;
  }
  return {
    key,
    lastOk: newest,
    async markOk(at) {
      if (!at || Number.isNaN(at.getTime())) throw new RangeError('markOk: a valid Date is required');
      // Only forward: a slower sync finishing later with an older `now` does not move the instant back.
      // resolvedAt is rewritten on every success, so a reopened row is closed again by the next one.
      const last = await newest();
      const target = last && last.getTime() > at.getTime() ? last : at;
      const data = { resolvedAt: target, meta: { heartbeat: key, lastOkAt: target.toISOString() } };
      const moved = await db.systemAlert.updateMany({ where, data });
      if (moved.count > 0) return;
      await db.systemAlert.create({
        data: {
          level: 'info',
          source: FANOUT_HEARTBEAT_SOURCE,
          message: 'Call change fan-out heartbeat: meta.lastOkAt is the last successful fan-out.',
          ...data,
        },
      });
    },
  };
}

/** The dedupeKey of the standing stale alert (one row while the fan-out stays stale). */
function staleDedupeKey(heartbeat: FanoutHeartbeat): string {
  return `${FANOUT_HEARTBEAT_SOURCE}:${heartbeat.key}-stale`;
}

/**
 * Never throws: the heartbeat is a guard, not part of the sync's work. A success also closes the
 * standing stale alert (NG-419 K3-2): once a fan-out succeeds the stale state is over, and leaving
 * the alert open would keep paging for a condition that no longer holds.
 */
async function markFanoutOk(heartbeat: FanoutHeartbeat, now: Date, alertSource: string): Promise<void> {
  try {
    await heartbeat.markOk(now);
  } catch (error) {
    logger.error(`[${alertSource}] call change fan-out heartbeat write failed:`, error);
    return;
  }
  await resolveAlerts({
    source: FANOUT_HEARTBEAT_SOURCE,
    meta: { [ALERT_DEDUPE_KEY_KEY]: staleDedupeKey(heartbeat) },
  });
  await resolveScheduledSinceReadFailed();
}

/** The scheduled job whose sync writes the fan-out heartbeat (`tr_agency_calls` has no cron of its own). */
export const FANOUT_SCHEDULED_JOB_ID = 'k1-daily-calls';

/**
 * NG-423 — the instant from which the fan-out is expected to have succeeded: the job's
 * `known_since` in graphile-worker's `_private_known_crontabs` (set once, the first time the worker
 * registers the crontab; a restart does not move it). `null` when the row does not exist yet.
 */
export type ScheduledSince = () => Promise<Date | null>;

/**
 * Standing error alert for a failing `known_since` read (NG-423 K1): a never-run job whose schedule
 * cannot be read must not look healthy. Its own dedupeKey, not the stale one.
 *
 * NG-423 K2-A: ONE fixed key for the whole fan-out, not one per caller. The alert belongs to the
 * fan-out, so the sweep that raised it and the sync that later succeeds (`markFanoutOk`, keyed by
 * `k1_daily_calls`) must address the same row; a per-caller key left the sweep's alert open forever.
 */
export function scheduledSinceReadFailedKey(): string {
  return `${FANOUT_HEARTBEAT_SOURCE}:call-change-fanout-scheduled-since-read-failed`;
}

/**
 * NG-418 K3-a — one standing error alert while the last successful fan-out is older than
 * {@link CALL_CHANGE_STALE_HOURS}; a later run folds into it (fixed dedupeKey) instead of adding
 * rows.
 *
 * Called from the sync AND from the daily alerts-sweep (NG-419 K4): a sync that ran once and then
 * stopped is still caught by the sweep, which does not need a sync run.
 *
 * NG-423 — a sync that NEVER succeeded has no heartbeat row. It is alerted the same way once the
 * job has been scheduled for longer than {@link CALL_CHANGE_STALE_HOURS} (`scheduledSince`, the
 * worker's `known_since`, read by the task on the worker connection). Without `scheduledSince` there
 * is no expected-since instant, so nothing is raised. A failing read of it raises its own standing
 * error alert (K1: a never-run job must not look healthy because its schedule is unreadable); the
 * alert closes on the next successful read. On a fresh install (`known_since` younger than the
 * threshold) no stale alert appears.
 *
 * Never throws (NG-423 K2-1): the check is a guard, so a failing alert write is logged and the
 * caller's work (a sync run, or the sweep) goes on — the same in the sync and in the sweep.
 */
export async function alertIfFanoutStale(
  heartbeat: FanoutHeartbeat,
  now: Date,
  alertSource: string,
  scheduledSince?: ScheduledSince
): Promise<void> {
  try {
    let last: Date | null;
    try {
      last = await heartbeat.lastOk();
    } catch (error) {
      logger.error(`[${alertSource}] call change fan-out heartbeat read failed:`, error);
      return;
    }
    let since: Date | null = last;
    let never = false;
    if (!last) {
      if (!scheduledSince) return;
      try {
        since = await scheduledSince();
      } catch (error) {
        logger.error(`[${alertSource}] call change fan-out scheduled-since read failed:`, error);
        await recordScheduledSinceReadFailed(alertSource);
        return;
      }
      await resolveScheduledSinceReadFailed();
      if (!since) return;
      never = true;
    } else {
      // A heartbeat exists, so the never-ok check is moot: any standing read-failed alert (raised
      // before the first success, possibly by another caller) closes here too (NG-423 K2-A).
      await resolveScheduledSinceReadFailed();
    }
    if (!since) return;
    const hours = (now.getTime() - since.getTime()) / 3_600_000;
    if (hours <= CALL_CHANGE_STALE_HOURS) return;
    const hoursSince = Math.floor(hours);
    const consequence =
      `A change older than ${CALL_CHANGE_REPLAY_HOURS} h is no longer retried: its opportunities are not sent back to G0.`;
    await recordAlert({
      level: 'error',
      source: FANOUT_HEARTBEAT_SOURCE,
      message: never
        ? `No call change fan-out has ever succeeded; the job has been scheduled for ${hoursSince} h. ${consequence}`
        : `No call change fan-out has succeeded for ${hoursSince} h. ${consequence}`,
      meta: {
        ...(never ? { neverOkSince: since.toISOString() } : { lastOkAt: since.toISOString() }),
        hoursSince,
        replayWindowHours: CALL_CHANGE_REPLAY_HOURS,
        seenBy: alertSource,
        ...(never ? { never: true } : {}),
      },
      dedupeKey: staleDedupeKey(heartbeat),
    });
  } catch (error) {
    logger.error(`[${alertSource}] call change fan-out stale check failed to write its alert:`, error);
  }
}

/** Never throws: the read-failed alert is itself a guard; a failing write is logged only. */
async function recordScheduledSinceReadFailed(alertSource: string): Promise<void> {
  try {
    await recordAlert({
      level: 'error',
      source: FANOUT_HEARTBEAT_SOURCE,
      // The error text is not stored (it may name the connection), only that the read failed.
      message:
        'Call change fan-out has never succeeded and its schedule could not be read, so it cannot be ' +
        'checked for staleness. A change older than ' +
        `${CALL_CHANGE_REPLAY_HOURS} h is no longer retried: its opportunities are not sent back to G0.`,
      meta: { replayWindowHours: CALL_CHANGE_REPLAY_HOURS, seenBy: alertSource },
      dedupeKey: scheduledSinceReadFailedKey(),
    });
  } catch (error) {
    logger.error(`[${alertSource}] scheduled-since read-failed alert write failed:`, error);
  }
}

/** Closes the read-failed alert once a read succeeds again (any caller). Never throws. */
async function resolveScheduledSinceReadFailed(): Promise<void> {
  try {
    await resolveAlerts({
      source: FANOUT_HEARTBEAT_SOURCE,
      meta: { [ALERT_DEDUPE_KEY_KEY]: scheduledSinceReadFailedKey() },
    });
  } catch (error) {
    logger.error('[call-changes] scheduled-since read-failed alert close failed:', error);
  }
}

/**
 * The sync's last step: carry this run's changes, and every change the stored logs hold from the
 * last {@link CALL_CHANGE_REPLAY_HOURS} (K3-3), to the linked opportunities. The topics are already
 * written with their change log, so the replay is read after this run's writes and a change of this
 * run shows up once (by changeId). A fan-out failure must not fail the sync, so it is logged and
 * raised as one standing SystemAlert (fixed dedupeKey, not one per run) and the counts say so; a
 * replay read that fails raises its own standing alert (NG-418 K3-c) and this run's changes are
 * still carried. A run that read the replay and reached every tenant moves the fan-out heartbeat;
 * a heartbeat older than {@link CALL_CHANGE_STALE_HOURS} raises an alert first (K3-a). `null` when
 * there is nothing to carry.
 */
export async function carryCallChanges(
  current: readonly TopicChangeEvent[],
  alertSource: string,
  propagate: (events: readonly TopicChangeEvent[]) => Promise<PropagationResult> = (events) =>
    propagateCallChanges(events),
  options: {
    now?: Date;
    loadReplay?: (since: Date) => Promise<TopicChangeEvent[]>;
    heartbeat?: FanoutHeartbeat;
    scheduledSince?: ScheduledSince;
  } = {}
): Promise<CallChangeSummary | null> {
  const dedupeKey = `${alertSource}:call-change-fanout-failed`;
  const now = options.now ?? new Date();
  const heartbeat = options.heartbeat ?? systemAlertHeartbeat();
  // NG-418 K3-a: warn while the replay window still holds what a failing streak left behind.
  // The never-run reader comes from the task (worker connection, src/lib/jobs/known-since.ts); none = no never-ok check here.
  await alertIfFanoutStale(heartbeat, now, alertSource, options.scheduledSince);
  // NG-417 K3-3: the last CALL_CHANGE_REPLAY_HOURS of every topic's log are carried again, so a
  // fan-out that failed or never ran is not lost when this run sees no new difference.
  const since = new Date(now.getTime() - CALL_CHANGE_REPLAY_HOURS * 3_600_000);
  let replayed: TopicChangeEvent[] = [];
  let replayOk = true;
  try {
    replayed = await (options.loadReplay ?? ((s: Date) => loadReplayEvents(prisma, s)))(since);
  } catch (error) {
    replayOk = false;
    logger.error(`[${alertSource}] call change replay read failed:`, error);
    // NG-418 K3-c: a replay that cannot be read carries nothing old; it must not stay a log line.
    // The error text is not stored (it may name the connection), only that the read failed.
    await recordAlert({
      level: 'error',
      source: alertSource,
      message:
        'Call change replay read failed; earlier changes were not carried again this run. ' +
        `A change older than ${CALL_CHANGE_REPLAY_HOURS} h is no longer retried.`,
      meta: { replayWindowHours: CALL_CHANGE_REPLAY_HOURS },
      dedupeKey: `${alertSource}:call-change-replay-failed`,
    });
  }
  const events = mergeChangeEvents(replayed, current);
  if (events.length === 0) {
    if (replayOk) await markFanoutOk(heartbeat, now, alertSource);
    return null;
  }
  const changeIds = events.slice(-20).map((e) => e.changeId);
  try {
    const r = await propagate(events);
    if (replayOk && r.tenantsFailed === 0) await markFanoutOk(heartbeat, now, alertSource);
    if (r.tenantsFailed > 0) {
      await recordAlert({
        level: 'error',
        source: alertSource,
        message:
          `Call change fan-out failed for ${r.tenantsFailed} tenant(s); their linked opportunities were not sent back to G0. ` +
          `Each sync retries changes up to ${CALL_CHANGE_REPLAY_HOURS} h old.`,
        meta: { tenantsFailed: r.tenantsFailed, changeIds },
        dedupeKey,
      });
    }
    return {
      topics: current.length,
      opportunitiesFlagged: r.opportunitiesFlagged,
      notificationsDispatched: r.notificationsDispatched,
      tenantsFailed: r.tenantsFailed,
      fanoutFailed: false,
      replayed: events.length - current.length,
    };
  } catch (error) {
    logger.error(`[${alertSource}] call change fan-out failed:`, error);
    await recordAlert({
      level: 'error',
      source: alertSource,
      message:
        'Call change fan-out failed; linked opportunities were not sent back to G0. ' +
        `Each sync retries changes up to ${CALL_CHANGE_REPLAY_HOURS} h old.`,
      meta: { changeIds },
      dedupeKey,
    });
    return {
      topics: current.length,
      opportunitiesFlagged: 0,
      notificationsDispatched: 0,
      tenantsFailed: 0,
      fanoutFailed: true,
      replayed: events.length - current.length,
    };
  }
}

/**
 * The log as the call detail screen reads it (PR #483 `CallChangeEntry`: id, at, actor, change,
 * tz), newest first. `change` is the changed field codes; the screen labels them.
 */
export function toCallChangeEntries(
  log: unknown
): Array<{ id: string; at: string; tz: string; actor: string; change: string; fields: TrackedTopicField[] }> {
  return readChangeLog(log)
    .map((r) => {
      const fields = r.fields.map((f) => f.field);
      return { id: r.id, at: r.at, tz: r.tz, actor: r.actor, change: fields.join(','), fields };
    })
    .reverse();
}

/** Labels the screen supplies (next-intl `t`), so this stays a pure, testable function. */
export interface CallChangeLabels {
  field: (field: TrackedTopicField) => string;
  /** `source` is what follows `sync:` in the actor ('k1', 'tr-agency:tubitak', …). */
  syncActor: (source: string) => string;
  /** Joins the field labels of one entry. */
  join: (labels: string[]) => string;
}

/**
 * The stored log as PR #483 `CallChangeEntry` rows: newest first, `tz` carried from the record
 * (always an IANA zone, 'UTC' when the call names none), the actor and the changed fields in the
 * reader's language. A field with no change left after the defensive read drops its entry.
 */
export function presentCallChanges(
  log: unknown,
  labels: CallChangeLabels
): Array<{ id: string; at: string; tz: string; actor: string; change: string }> {
  return toCallChangeEntries(log)
    .filter((e) => e.fields.length > 0)
    .map((e) => ({
      id: e.id,
      at: e.at,
      tz: e.tz,
      actor: e.actor.startsWith('sync:') ? labels.syncActor(e.actor.slice('sync:'.length)) : e.actor,
      change: labels.join(e.fields.map((f) => labels.field(f))),
    }));
}
