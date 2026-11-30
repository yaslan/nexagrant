import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma, withTenant, type TenantTx } from '@/lib/db';
import { errorMessage } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { dispatchNotification } from '@/lib/notifications/preferences';
import { recordAlert } from '@/lib/observability/system-alert';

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

/**
 * The tracked fields whose value changes when `after` is written over `before`. A field absent
 * from `after` (undefined) is not written, so it is not a change. Values are compared in canonical
 * form: key order, `Date` vs ISO string and bigint vs string do not count as changes.
 */
export function diffTopic(before: TopicSnapshot, after: TopicSnapshot): CallFieldChange[] {
  const out: CallFieldChange[] = [];
  for (const field of TRACKED_TOPIC_FIELDS) {
    if (after[field] === undefined) continue;
    const from = normalize(field, before[field]);
    const to = normalize(field, after[field]);
    if (JSON.stringify(from) !== JSON.stringify(to)) out.push({ field, from, to });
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
}

/**
 * What the sync adds to its `topic.update` data for an existing topic: the new log when a tracked
 * field changes, nothing otherwise. `event` is what to hand {@link propagateCallChanges}.
 */
export function planTopicChange(
  existing: TopicChangeRow,
  after: TopicSnapshot,
  options: { actor: string; now?: Date }
): { data: { changeLog?: Prisma.InputJsonValue }; event: TopicChangeEvent | null } {
  const fields = diffTopic(existing, after);
  if (fields.length === 0) return { data: {}, event: null };
  const entry = buildChangeEntry({
    fields,
    at: options.now ?? new Date(),
    tz: changeTz(after.deadlines ?? existing.deadlines),
    actor: options.actor,
  });
  return {
    data: { changeLog: appendChangeLog(existing.changeLog, entry) as unknown as Prisma.InputJsonValue },
    event: { topicId: existing.id, identifier: existing.identifier, changeId: entry.id, fields: fields.map((f) => f.field) },
  };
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
  const byKey = new Map<string, TopicChangeEvent>();
  for (const e of events) {
    byKey.set(e.topicId, e);
    byKey.set(e.identifier, e);
  }
  const opps = await tx.opportunity.findMany({
    where: {
      tenantId,
      deletedAt: null,
      status: { in: [...REAPPROVAL_STATUSES] },
      topicId: { in: [...byKey.keys()] },
    },
    select: { id: true, topicId: true, ownerId: true, workspaceId: true, g0ReapprovalRequiredAt: true },
    orderBy: { id: 'asc' },
  });
  if (opps.length === 0) return counts;

  const members = await liveMemberIds(tx, tenantId, [
    ...new Set(opps.map((o) => o.ownerId).filter((id): id is string => !!id)),
  ]);
  let owners: string[] | null = null;

  for (const opp of opps) {
    const event = opp.topicId ? byKey.get(opp.topicId) : undefined;
    if (!event) continue;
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
}

/**
 * The sync's last step: carry this run's changes to the linked opportunities. The topics are
 * already written with their change log; a fan-out failure must not fail the sync, so it is logged
 * and raised as one standing SystemAlert (fixed dedupeKey, not one per run) and the counts say so.
 * `null` when nothing changed.
 */
export async function carryCallChanges(
  events: readonly TopicChangeEvent[],
  alertSource: string,
  propagate: typeof propagateCallChanges = propagateCallChanges
): Promise<CallChangeSummary | null> {
  if (events.length === 0) return null;
  const changeIds = events.slice(0, 20).map((e) => e.changeId);
  const dedupeKey = `${alertSource}:call-change-fanout-failed`;
  try {
    const r = await propagate(events);
    if (r.tenantsFailed > 0) {
      await recordAlert({
        level: 'error',
        source: alertSource,
        message: `Call change fan-out failed for ${r.tenantsFailed} tenant(s); their linked opportunities were not sent back to G0.`,
        meta: { tenantsFailed: r.tenantsFailed, changeIds },
        dedupeKey,
      });
    }
    return {
      topics: events.length,
      opportunitiesFlagged: r.opportunitiesFlagged,
      notificationsDispatched: r.notificationsDispatched,
      tenantsFailed: r.tenantsFailed,
      fanoutFailed: false,
    };
  } catch (error) {
    logger.error(`[${alertSource}] call change fan-out failed:`, error);
    await recordAlert({
      level: 'error',
      source: alertSource,
      message: 'Call change fan-out failed; linked opportunities were not sent back to G0.',
      meta: { changeIds },
      dedupeKey,
    });
    return { topics: events.length, opportunitiesFlagged: 0, notificationsDispatched: 0, tenantsFailed: 0, fanoutFailed: true };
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
