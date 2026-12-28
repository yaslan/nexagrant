/**
 * NexaGrant usage counters (NG-250): what a NexaGrant tenant has used against the limits its
 * plan sets, and the refusals at those limits.
 *
 *   - seats              — members + pending (unexpired, unaccepted) invitations, the count the
 *                          platform seat limit already uses (src/lib/billing/seat-limit.ts).
 *                          Enforced only behind NG_SEAT_LIMIT_ENFORCED: the per-plan seat counts
 *                          wait on approval, so until then the number is shown, not applied.
 *   - ai_writing_monthly — text generations of the tenant since 00:00 Istanbul on the 1st of the
 *                          current Istanbul month (K-584612 = A): the `AiUsageLog` rows
 *                          `generateCompletion` writes, one per generation. Embedding rows
 *                          (`embedText`: RAG ingest chunks and search queries, credits 0) are
 *                          not writings and are not counted, so a RAG-backed writing is one
 *                          operation and a document upload is none. They are told apart by
 *                          model name (src/lib/llm-embedding-model.ts; the table has no kind
 *                          column). Enforced in `generateCompletion` (src/lib/llm.ts) under the
 *                          tenant's credit lock, before the provider is called. A call in flight
 *                          counts too (NG-271): the check takes an `NgAiQuotaHold`, the call's
 *                          usage row replaces it, a call that delivers nothing gives it back.
 *                          NG-639: a tenant on a live platform plan (Basic and up, whoever put it
 *                          there) has no count: that plan sells AI by monthly credits, and
 *                          `generateCompletion` already refuses a call the credits do not cover.
 *   - eligibility_check  — call-fit checks (M0) opened since 00:00 Istanbul on the 1st (NG-629). One
 *                          check = the reasoned result of one call opened in the month; opening it
 *                          again that month is free (`CallFitCheck`, unique per tenant, month, call).
 *                          Enforced in `takeEligibilityCheck` under a per-tenant lock. A live
 *                          platform plan above Discover has no count, like AI writing.
 *
 * K-584603 = A: a tenant without an `NgSubscription` row is not a NexaGrant tenant; seats and AI
 * writing do not count or refuse it — the platform's own limits (credits, seats) stand. The
 * exception is eligibility_check: the owner's rule is "free plan 3, paid plan unlimited" in both
 * catalogues, so such a tenant on Discover gets the fallback plan's number.
 */
import crypto from 'node:crypto';
import type { TenantTx } from '@/lib/db';
import { env } from '@/lib/env';
import { getEntitlements } from '@/lib/billing';
import { lockTenantSeats, seatInvitationRole, seatMembershipWhere } from '@/lib/billing/seat-limit';
import { EMBEDDING_MODEL_PREFIX } from '@/lib/llm-embedding-model';
import { requireActionId } from '@/lib/required-id';
import { NG_PLAN_LIMIT_REACHED } from './codes';
import { featureLimit, type NgFeatureLimit } from './entitlement';
import type { NgFeatureKey } from './features';
import { platformPlanGrants, platformPlanMetersAi } from './platform-features';
import { readNgBillingState, type NgBillingState } from './repository';

const ISTANBUL = 'Europe/Istanbul';

export { NG_PLAN_LIMIT_REACHED };

/** A counted limit of the plan is used up. Crosses the server-action boundary as `digest`. */
export class NgPlanLimitError extends Error {
  readonly code = NG_PLAN_LIMIT_REACHED;
  readonly digest = NG_PLAN_LIMIT_REACHED;
  constructor(
    readonly feature: NgFeatureKey,
    readonly used: number,
    readonly limit: number | null
  ) {
    super(`NexaGrant plan limit reached: ${feature} ${used}/${limit ?? 'unlimited'}`);
    this.name = 'NgPlanLimitError';
  }
}

/** One counter as the plan screen reads it. `limit` null = unlimited; 0 = not in the plan. */
export interface NgCounter {
  used: number;
  limit: number | null;
}

export interface NgUsage {
  seats: NgCounter;
  aiWritingMonthly: NgCounter & { periodStart: Date };
}

/** Pure: may one more be used, with `used` already used? Not granted or 0 → never. */
export function ngLimitAllows(limit: NgFeatureLimit, used: number): boolean {
  if (!limit.granted) return false;
  if (limit.limit === null) return true;
  return used < limit.limit;
}

/** True only when NG_SEAT_LIMIT_ENFORCED is the literal `true` (default off). */
export function ngSeatEnforcementOn(source: { NG_SEAT_LIMIT_ENFORCED?: string } = env): boolean {
  return source.NG_SEAT_LIMIT_ENFORCED === 'true';
}

function istanbulYearMonth(at: Date): { y: number; m: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: ISTANBUL, year: 'numeric', month: '2-digit' }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { y: get('year'), m: get('month') };
}

function istanbulOffsetMinutes(at: Date): number {
  const name =
    new Intl.DateTimeFormat('en-US', { timeZone: ISTANBUL, timeZoneName: 'longOffset' })
      .formatToParts(at)
      .find((p) => p.type === 'timeZoneName')?.value ?? 'GMT+03:00';
  const match = /GMT([+-])(\d{2}):?(\d{2})?/.exec(name);
  if (!match) return 0;
  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3] ?? 0));
}

/** 00:00 Istanbul on the 1st of the Istanbul month `at` falls in, as a UTC instant. */
export function istanbulMonthStart(at: Date): Date {
  const { y, m } = istanbulYearMonth(at);
  const localMidnightAsUtc = Date.UTC(y, m - 1, 1);
  return new Date(localMidnightAsUtc - istanbulOffsetMinutes(new Date(localMidnightAsUtc)) * 60_000);
}

function counterLimit(l: NgFeatureLimit): number | null {
  return l.granted ? l.limit : 0;
}

/** The monthly AI writing limit in force: the NexaGrant plan's, or none on a live platform plan (NG-639). */
async function aiWritingLimit(tx: TenantTx, tenantId: string, state: NgBillingState): Promise<NgFeatureLimit> {
  const limit = featureLimit(state.entitlement, 'ai_writing_monthly');
  if (limit.granted && limit.limit === null) return limit;
  return platformPlanMetersAi(await getEntitlements(tenantId, tx)) ? { granted: true, limit: null } : limit;
}

async function countSeats(tx: TenantTx, tenantId: string, at: Date, exceptEmail?: string): Promise<number> {
  // Sequential: one connection holds this transaction.
  const members = await tx.membership.count({ where: seatMembershipWhere(tenantId) });
  const pending = await tx.invitation.count({
    where: {
      tenantId,
      expires: { gt: at },
      acceptedAt: null,
      ...(exceptEmail ? { NOT: { email: exceptEmail } } : {}),
      ...seatInvitationRole(),
    },
  });
  return members + pending;
}

async function countAiThisMonth(tx: TenantTx, tenantId: string, at: Date): Promise<{ used: number; periodStart: Date }> {
  const periodStart = istanbulMonthStart(at);
  // Generations only: an embedding row (embedText) is not a writing (review B2, K-584612 = A).
  const used = await tx.aiUsageLog.count({
    where: { tenantId, createdAt: { gte: periodStart }, NOT: { model: { startsWith: EMBEDDING_MODEL_PREFIX } } },
  });
  return { used, periodStart };
}

/** The counters of a NexaGrant tenant at `now`; null for a tenant without a NexaGrant row. */
export async function readNgUsage(
  tx: TenantTx,
  tenantId: string,
  now?: Date,
  state?: NgBillingState
): Promise<NgUsage | null> {
  const at = now ?? new Date();
  const s = state ?? (await readNgBillingState(tx, tenantId, at));
  if (s.source !== 'subscription') return null;
  const seats = await countSeats(tx, tenantId, at);
  const ai = await countAiThisMonth(tx, tenantId, at);
  return {
    seats: { used: seats, limit: counterLimit(featureLimit(s.entitlement, 'seats')) },
    aiWritingMonthly: {
      used: ai.used,
      limit: counterLimit(await aiWritingLimit(tx, tenantId, s)),
      periodStart: ai.periodStart,
    },
  };
}

/**
 * How long an in-flight hold counts (NG-271). Longer than any single generateCompletion (its
 * retries included), so a running call is never uncounted; short enough that a hold leaked by a
 * dead process (deploy, crash, platform timeout) frees the allowance within minutes, not never.
 */
export const NG_AI_HOLD_TTL_MS = 15 * 60_000;

/**
 * Refuses one more model call past the plan's monthly AI allowance. Call with the tenant's
 * credit lock held (`lockTenantCredits`), so concurrent calls count one after another.
 *
 * NG-271: the lock is released when the caller's transaction commits, before the provider is
 * called, and the call's `AiUsageLog` row is written only after the answer. So the count is the
 * month's usage rows PLUS the calls in flight: a passing check takes an `NgAiQuotaHold` (in the
 * caller's transaction) and returns its id. The caller removes it with {@link releaseNgAiHold} —
 * in the transaction that writes the usage row, or when the call delivers nothing. A hold nobody
 * removed stops counting at `expiresAt` ({@link NG_AI_HOLD_TTL_MS}) and is deleted here.
 *
 * Returns undefined, and takes no hold, when nothing is counted: a tenant without a NexaGrant row
 * a plan with no AI limit, or a tenant whose platform plan meters AI by credits (NG-639).
 */
export async function assertNgAiQuota(tx: TenantTx, tenantId: string, now?: Date): Promise<string | undefined> {
  const at = now ?? new Date();
  const state = await readNgBillingState(tx, tenantId, at);
  if (state.source !== 'subscription') return undefined;
  const limit = await aiWritingLimit(tx, tenantId, state);
  if (limit.granted && limit.limit === null) return undefined;
  // The deleteMany below must never lose its tenant filter.
  requireActionId(tenantId, 'tenantId');
  // Sequential: one connection holds this transaction.
  await tx.ngAiQuotaHold.deleteMany({ where: { tenantId, expiresAt: { lte: at } } });
  const { used } = await countAiThisMonth(tx, tenantId, at);
  const inFlight = await tx.ngAiQuotaHold.count({ where: { tenantId, expiresAt: { gt: at } } });
  if (!ngLimitAllows(limit, used + inFlight)) {
    throw new NgPlanLimitError('ai_writing_monthly', used + inFlight, counterLimit(limit));
  }
  const hold = await tx.ngAiQuotaHold.create({
    data: { tenantId, expiresAt: new Date(at.getTime() + NG_AI_HOLD_TTL_MS) },
    select: { id: true },
  });
  return hold.id;
}

/** Removes one in-flight hold taken by {@link assertNgAiQuota}. Idempotent: a missing hold is fine. */
export async function releaseNgAiHold(tx: TenantTx, tenantId: string, holdId: string): Promise<void> {
  requireActionId(tenantId, 'tenantId');
  requireActionId(holdId, 'holdId');
  await tx.ngAiQuotaHold.deleteMany({ where: { tenantId, id: holdId } });
}

/**
 * Refuses an invitation past the plan's seat limit — only with NG_SEAT_LIMIT_ENFORCED on.
 * `email` is the address being invited: its own pending invitation is replaced, not added.
 * Takes the tenant's seat lock (re-entrant within the transaction).
 */
export async function assertNgSeatAvailable(
  tx: TenantTx,
  tenantId: string,
  email: string,
  now?: Date,
  flags: { NG_SEAT_LIMIT_ENFORCED?: string } = env
): Promise<void> {
  if (!ngSeatEnforcementOn(flags)) return;
  const at = now ?? new Date();
  const state = await readNgBillingState(tx, tenantId, at);
  if (state.source !== 'subscription') return;
  await lockTenantSeats(tx, tenantId);
  const limit = featureLimit(state.entitlement, 'seats');
  const used = await countSeats(tx, tenantId, at, email);
  if (!ngLimitAllows(limit, used)) throw new NgPlanLimitError('seats', used, counterLimit(limit));
}

/** The monthly call-fit check allowance as a response carries it. `limit`/`remaining` null = unlimited. */
export interface NgCheckAllowance {
  limit: number | null;
  used: number;
  remaining: number | null;
  /** 00:00 Istanbul on the 1st of the next month: the instant the allowance is full again. */
  renewsAt: Date;
}

/** 00:00 Istanbul on the 1st of the month after the one `at` falls in. */
export function istanbulNextMonthStart(at: Date): Date {
  // The 1st plus 32 days is always inside the next month.
  return istanbulMonthStart(new Date(istanbulMonthStart(at).getTime() + 32 * 24 * 60 * 60_000));
}

function checkAllowance(limit: NgFeatureLimit, used: number, at: Date): NgCheckAllowance {
  const max = counterLimit(limit);
  return { limit: max, used, remaining: max === null ? null : Math.max(0, max - used), renewsAt: istanbulNextMonthStart(at) };
}

/** The check limit in force: the NexaGrant plan's number, or none on a paid platform plan. */
async function eligibilityCheckLimit(tx: TenantTx, tenantId: string, at: Date): Promise<NgFeatureLimit> {
  const state = await readNgBillingState(tx, tenantId, at);
  const limit = featureLimit(state.entitlement, 'eligibility_check');
  if (limit.granted && limit.limit === null) return limit;
  const paid = platformPlanGrants(await getEntitlements(tenantId, tx), 'eligibility_check');
  return paid ? { granted: true, limit: null } : limit;
}

async function checksThisMonth(tx: TenantTx, tenantId: string, at: Date): Promise<Set<string>> {
  const rows = await tx.callFitCheck.findMany({
    where: { tenantId, monthStart: istanbulMonthStart(at) },
    select: { topicIdentifier: true },
  });
  return new Set(rows.map((r) => r.topicIdentifier));
}

/** The allowance at `at` and the calls already opened this month. Reads only. */
export async function readEligibilityChecks(
  tx: TenantTx,
  tenantId: string,
  at: Date
): Promise<{ allowance: NgCheckAllowance; opened: ReadonlySet<string> }> {
  const limit = await eligibilityCheckLimit(tx, tenantId, at);
  const opened = await checksThisMonth(tx, tenantId, at);
  return { allowance: checkAllowance(limit, opened.size, at), opened };
}

export interface NgCheckResult {
  /** False when this month's allowance is used up and the call was not opened before. */
  allowed: boolean;
  /** True only when this request used one check. */
  charged: boolean;
  allowance: NgCheckAllowance;
}

/**
 * Opens one call's reasoned result for the month: free when the plan has no limit or the call is
 * already open this month, one check otherwise, refused when none is left. The per-tenant lock is
 * held to the end of the caller's transaction, so concurrent requests count one after another; keep
 * that transaction short. The key is its own, so a check never waits on a running AI call.
 */
export async function takeEligibilityCheck(
  tx: TenantTx,
  tenantId: string,
  topicIdentifier: string,
  at: Date
): Promise<NgCheckResult> {
  const limit = await eligibilityCheckLimit(tx, tenantId, at);
  if (!(limit.granted && limit.limit === null)) {
    const key = crypto.createHash('sha256').update(`call-fit-check:${tenantId}`).digest().readBigInt64BE(0);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key})`;
  }
  const opened = await checksThisMonth(tx, tenantId, at);
  const free = (limit.granted && limit.limit === null) || opened.has(topicIdentifier);
  if (free) return { allowed: true, charged: false, allowance: checkAllowance(limit, opened.size, at) };
  if (!ngLimitAllows(limit, opened.size)) {
    return { allowed: false, charged: false, allowance: checkAllowance(limit, opened.size, at) };
  }
  await tx.callFitCheck.create({ data: { tenantId, monthStart: istanbulMonthStart(at), topicIdentifier } });
  return { allowed: true, charged: true, allowance: checkAllowance(limit, opened.size + 1, at) };
}
