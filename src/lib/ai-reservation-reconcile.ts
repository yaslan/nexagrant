/**
 * NG-498 (NG-202 B3) — reconciles AI credit reservations left behind by a crashed process.
 *
 * A reservation is one `usage:<module>` CreditLedger debit taken under the tenant lock BEFORE the
 * model call (llm.ts reserveAiAction). It is closed in exactly one of two ways:
 *   • refunded — a `refund:<module>` row with the same refId (releaseAiReservation): the call delivered nothing;
 *   • settled  — a `settle:<module>` zero-delta row with the same refId (settleAiReservation): the result
 *     was delivered, the debit stands as the charge.
 * A process that dies between the reservation and both of those leaves the debit open forever: the
 * tenant pays for a result that never arrived, and nothing alerts. This module finds those debits and
 * gives them back through the one refund path (releaseAiReservation). No credit formula is copied here.
 *
 * Safety:
 *   • Only reservation-shaped refIds of the modules named in `patterns` are candidates. An unreserved
 *     debit (llm.ts writes `usage:<module>` with refId = proposalId) is not a reservation and is skipped.
 *   • Only debits created inside [since, before) are candidates. `since` is the rollout of the settle
 *     marker of EACH module (see `settleFloor`): a delivered result from before it has no marker, and must
 *     not be refunded. `before` is a safety margin, not a guarantee: a M17/M18 run is bounded by its own
 *     timeouts. Every generateCompletion call is bounded by LLM_CALL_TOTAL_MS (NG-510, llm-limits.ts): a reserved
 *     call is in flight for at most that plus the retry overshoot. `before` is at least MIN_IN_FLIGHT_MINUTES
 *     old, which covers that bound with a tail for the settle and refund writes. A result delivered after the
 *     refund (only possible if the bound is ever broken) is still raised as an `llm-settle` error alert.
 *   • The refund re-checks, under the tenant lock, that no settle or refund row has appeared since the
 *     scan; a result delivered in between keeps its charge.
 *   • Idempotent: once refunded, the reservation has a refund row and is no longer a candidate.
 *   • The scan is per tenant (`withTenant`): CreditLedger is FORCE RLS and is not opened to the
 *     cross-tenant system scope, so an unscoped scan would read 0 rows and report a clean estate.
 */
import { prisma, withTenant } from '@/lib/db';
import { lockTenantCredits, releaseAiReservation } from '@/lib/llm';
import { LLM_CALL_TOTAL_MS, LLM_RETRY_OVERSHOOT_MS } from '@/lib/llm-limits';
import { recordAlert } from '@/lib/observability/system-alert';
import { errorMessage } from '@/lib/errors';

/**
 * The refId shape each module's reservation is written with. M18: `reserveM18Action` →
 * `M18:<purpose>:<uuid>`. M17: `runRef` → `<analysisId>:<claim epoch ms>`.
 */
export const RESERVATION_REF_PATTERNS: Readonly<Record<string, RegExp>> = {
  M17: /^[^:\s]+:\d+$/,
  M18: /^M18:[^:\s]+:[0-9a-fA-F-]{36}$/,
  // NG-501: the generic `generateCompletion` reservation, `<module>:<purpose>:<uuid>` (llm.ts). A purpose
  // may contain spaces and colons (e.g. `Drafting section: x`), so it is `.+`, not `[^:\s]+`.
  M2: genericReservationRef('M2'),
  M6: genericReservationRef('M6'),
  M7: genericReservationRef('M7'),
  M9: genericReservationRef('M9'),
  M10: genericReservationRef('M10'),
};

/** The `generateCompletion` reservation refId of one module: `<module>:<purpose>:<uuid>`. */
function genericReservationRef(module: string): RegExp {
  return new RegExp(`^${module}:.+:[0-9a-fA-F-]{36}$`);
}

/** The settle and refund writes, the tenant-lock wait and clock skew, after a call's own limit (NG-510). */
export const RECONCILE_TAIL_MS = 5 * 60_000;

/**
 * The shortest `before` age a reconcile run accepts (NG-498 B-2), derived from the call limit (NG-510):
 * a reserved call is in flight for at most LLM_CALL_TOTAL_MS + LLM_RETRY_OVERSHOOT_MS, and its settle or refund
 * write lands within RECONCILE_TAIL_MS. The M17 run (MAX_RUN 5 min + 1 min stale claim) and the M18 call
 * (one generateCompletion) both sit inside that bound. Derived, not written by hand: change the limit in llm-limits.ts.
 */
export const MIN_IN_FLIGHT_MINUTES = Math.ceil((LLM_CALL_TOTAL_MS + LLM_RETRY_OVERSHOOT_MS + RECONCILE_TAIL_MS) / 60_000);

/**
 * The settle-marker rollout for M17 and M18 (NG-498 Ö-4): the commit that introduced `settleAiReservation`
 * (fe3df18a, 2026-12-08 10:07:31 UTC). No settle row exists before it, so a `since` earlier than this would
 * refund delivered history. The real deploy time is later; use that when running the reconcile.
 */
export const SETTLE_MARKER_FLOOR = new Date('2026-12-08T10:07:31Z');

/**
 * The settle-marker rollout for the generic `generateCompletion` modules (M2, M6, M7, M9, M10), NG-501: the
 * LIVE deploy, not a dev commit time (NG-510 B-1). The first live release whose llm.ts writes the generic
 * `settle:` row is efe80899 (370afb8a, live before it, has none). Its worker, the last process of that
 * deploy, started 2026-12-16 21:09:56.955 UTC; the floor is rounded up past it (NG-532). Never move it
 * earlier: `--apply` would then refund results that were delivered before the marker existed.
 * `null` would be fail-closed (every generic module refused).
 */
export const GENERIC_SETTLE_FLOOR: Date | null = new Date('2026-12-16T21:15:00Z');

const GENERIC_MODULES: ReadonlySet<string> = new Set(['M2', 'M6', 'M7', 'M9', 'M10']);

/**
 * The settle-marker rollout of one module, or `null` when it is not known yet. `generic` has no default
 * (NG-510 Ö-3): an `undefined` floor is read as `null` (fail-closed), never as the constant.
 */
export function settleFloor(module: string, generic: Date | null): Date | null {
  if (module === 'M17' || module === 'M18') return SETTLE_MARKER_FLOOR;
  if (GENERIC_MODULES.has(module)) return generic ?? null;
  return null;
}

/**
 * Refuses a `since` earlier than the settle-marker rollout of any listed module (NG-501 B-1). The floor is
 * per module: an M18 window may start at the M17/M18 rollout, a generic-module window needs its own floor.
 * `generic` is required, with no default (NG-510 Ö-3): a default would turn an `undefined` floor into the constant.
 * Callers pass GENERIC_SETTLE_FLOOR or an injected value; `null` means "no floor" (fail-closed).
 */
export function assertSinceAllowed(options: { modules: readonly string[]; since: Date }, generic: Date | null): void {
  for (const name of options.modules) {
    const floor = settleFloor(name, generic ?? null);
    if (floor === null) {
      throw new Error(
        GENERIC_MODULES.has(name)
          ? `module ${name}: no settle-marker floor (GENERIC_SETTLE_FLOOR is unset, i.e. null); set it to the generic settle-marker rollout date before scanning this module`
          : `unknown module ${name}: no settle-marker floor`,
      );
    }
    if (options.since < floor) {
      throw new Error(`since ${options.since.toISOString()} is before the settle marker of ${name} (${floor.toISOString()}); use that module's deploy time`);
    }
  }
}

export interface ReservationDebit {
  tenantId: string;
  module: string;
  refId: string;
  createdAt: Date;
}

export interface LedgerMarker {
  tenantId: string;
  refId: string;
  reason: string;
}

export type OrphanReservation = ReservationDebit;

export interface ReconcileWindow {
  /** Inclusive lower bound of the debit's `createdAt`: the settle-marker rollout. */
  since: Date;
  /** Exclusive upper bound: a debit younger than this may still be in flight. */
  before: Date;
}

function closeKey(tenantId: string, module: string, refId: string): string {
  return `${tenantId}\u0000${module}\u0000${refId}`;
}

/**
 * Pure: the reservations that are still open in the window. `markers` are every `refund:` and `settle:`
 * row for the candidates (any time, not only in the window: a marker written later still closes it).
 */
export function findOrphanReservations(
  debits: readonly ReservationDebit[],
  markers: readonly LedgerMarker[],
  window: ReconcileWindow,
  patterns: Readonly<Record<string, RegExp>> = RESERVATION_REF_PATTERNS,
): OrphanReservation[] {
  if (!(window.since instanceof Date) || Number.isNaN(window.since.getTime())) throw new Error('since must be a valid Date');
  if (!(window.before instanceof Date) || Number.isNaN(window.before.getTime())) throw new Error('before must be a valid Date');

  const closed = new Set<string>();
  for (const m of markers) {
    const match = /^(refund|settle):(.+)$/.exec(m.reason);
    if (match && m.refId) closed.add(closeKey(m.tenantId, match[2]!, m.refId));
  }

  const seen = new Set<string>();
  const orphans: OrphanReservation[] = [];
  for (const d of debits) {
    const pattern = patterns[d.module];
    if (!pattern || !pattern.test(d.refId)) continue;
    if (d.createdAt < window.since || d.createdAt >= window.before) continue;
    const key = closeKey(d.tenantId, d.module, d.refId);
    if (closed.has(key) || seen.has(key)) continue;
    seen.add(key);
    orphans.push(d);
  }
  return orphans;
}

const REF_ID_CHUNK = 500;

/** Reads the open-reservation candidates of every tenant (per-tenant scan; see the header). */
export async function scanOrphanReservations(modules: readonly string[], window: ReconcileWindow): Promise<OrphanReservation[]> {
  const tenants = await prisma.tenant.findMany({ select: { id: true } });
  const debits: ReservationDebit[] = [];
  const markers: LedgerMarker[] = [];
  for (const { id: tenantId } of tenants) {
    const tenantDebits = await withTenant(tenantId, (tx) =>
      tx.creditLedger.findMany({
        where: {
          tenantId,
          delta: { lt: 0 },
          reason: { in: modules.map((m) => `usage:${m}`) },
          createdAt: { gte: window.since, lt: window.before },
          refId: { not: null },
        },
        select: { tenantId: true, refId: true, reason: true, createdAt: true },
      }),
    );
    if (tenantDebits.length === 0) continue;
    const refIds = [...new Set(tenantDebits.map((d) => d.refId!))];
    const tenantMarkers: LedgerMarker[] = [];
    for (let i = 0; i < refIds.length; i += REF_ID_CHUNK) {
      const chunk = refIds.slice(i, i + REF_ID_CHUNK);
      const rows = await withTenant(tenantId, (tx) =>
        tx.creditLedger.findMany({
          where: {
            tenantId,
            refId: { in: chunk },
            OR: [
              { reason: { in: modules.map((m) => `refund:${m}`) } },
              { reason: { in: modules.map((m) => `settle:${m}`) } },
            ],
          },
          select: { tenantId: true, refId: true, reason: true },
        }),
      );
      for (const r of rows) tenantMarkers.push({ tenantId: r.tenantId, refId: r.refId!, reason: r.reason });
    }
    for (const d of tenantDebits) {
      debits.push({ tenantId: d.tenantId, module: d.reason.slice('usage:'.length), refId: d.refId!, createdAt: d.createdAt });
    }
    markers.push(...tenantMarkers);
  }
  return findOrphanReservations(debits, markers, window);
}

export type RefundOutcome = 'refunded' | 'settled_meanwhile' | 'already_closed';

/**
 * Refunds one orphan under the tenant lock. Re-reads the markers under the lock: a settle row written
 * after the scan means the result was delivered, and the debit stands.
 */
export async function refundOrphanReservation(orphan: OrphanReservation): Promise<RefundOutcome> {
  return withTenant(orphan.tenantId, async (tx) => {
    await lockTenantCredits(tx, orphan.tenantId);
    const settled = await tx.creditLedger.findFirst({
      where: { tenantId: orphan.tenantId, refId: orphan.refId, reason: `settle:${orphan.module}` },
      select: { id: true },
    });
    if (settled) return 'settled_meanwhile' as const;
    const refunded = await tx.creditLedger.findFirst({
      where: { tenantId: orphan.tenantId, refId: orphan.refId, reason: `refund:${orphan.module}` },
      select: { id: true },
    });
    if (refunded) return 'already_closed' as const;
    await releaseAiReservation(tx, { tenantId: orphan.tenantId, module: orphan.module, refId: orphan.refId });
    return 'refunded' as const;
  });
}

/**
 * Refuses a run that could refund a live reservation or that silently scans nothing:
 *  - a module with no refId pattern (NG-498 Ö-2): `RESERVATION_REF_PATTERNS` has no entry, so the scan
 *    would skip it and report a clean estate;
 *  - a `before` younger than MIN_IN_FLIGHT_MINUTES (NG-498 B-2): an in-flight run could be refunded.
 */
export function assertReconcilable(options: Pick<ReconcileOptions, 'modules' | 'before'>): void {
  if (options.modules.length === 0) throw new Error('modules is empty');
  for (const name of options.modules) {
    if (!RESERVATION_REF_PATTERNS[name]) {
      throw new Error(`unknown module ${name}: no reservation refId pattern (known: ${Object.keys(RESERVATION_REF_PATTERNS).join(', ')})`);
    }
  }
  const ageMs = Date.now() - options.before.getTime();
  if (ageMs < MIN_IN_FLIGHT_MINUTES * 60_000) {
    throw new Error(`before must be at least ${MIN_IN_FLIGHT_MINUTES} minutes in the past (a live run may still deliver)`);
  }
}

export interface ReconcileOptions extends ReconcileWindow {
  modules: readonly string[];
  /** false (default): report only, write nothing. */
  apply: boolean;
  /**
   * Test seam only: overrides GENERIC_SETTLE_FLOOR. The CLI does not expose it, so an operator cannot
   * lower the generic floor; production runs use the constant.
   */
  genericSettleFloor?: Date | null;
}

export interface ReconcileResult {
  apply: boolean;
  candidates: number;
  refunded: number;
  settledMeanwhile: number;
  alreadyClosed: number;
  failed: number;
  orphans: Array<{ tenantId: string; module: string; refId: string; createdAt: string }>;
}

/**
 * Finds the open reservations of `modules` in the window and, with `apply`, refunds each one. A refund
 * that still throws is reported as an `llm-refund` error alert (the same queue llm.ts uses) and the run
 * goes on: one failing tenant must not block the others. Summary goes to an `llm-reconcile` info alert
 * only when something was written.
 */
export async function reconcileAiReservations(options: ReconcileOptions): Promise<ReconcileResult> {
  assertReconcilable(options);
  // `in`, not `??`: an injected null means "no floor" (fail-closed), and must not fall back to the constant.
  // `?? null` too: an injected `undefined` is also "no floor" (NG-510 Ö-3), not the constant.
  assertSinceAllowed(options, 'genericSettleFloor' in options ? (options.genericSettleFloor ?? null) : GENERIC_SETTLE_FLOOR);
  const orphans = await scanOrphanReservations(options.modules, options);
  const result: ReconcileResult = {
    apply: options.apply,
    candidates: orphans.length,
    refunded: 0,
    settledMeanwhile: 0,
    alreadyClosed: 0,
    failed: 0,
    orphans: orphans.map((o) => ({ tenantId: o.tenantId, module: o.module, refId: o.refId, createdAt: o.createdAt.toISOString() })),
  };
  if (!options.apply) return result;

  for (const orphan of orphans) {
    try {
      const outcome = await refundOrphanReservation(orphan);
      if (outcome === 'refunded') result.refunded += 1;
      else if (outcome === 'settled_meanwhile') result.settledMeanwhile += 1;
      else result.alreadyClosed += 1;
    } catch (error) {
      result.failed += 1;
      console.error('[ai-reservation-reconcile] refund failed', orphan.module, orphan.refId, errorMessage(error));
      try {
        await recordAlert({
          level: 'error',
          source: 'llm-refund',
          message: 'AI credit reservation could not be refunded by the reconciler; the debit stands until reconciled',
          meta: { module: orphan.module, reservation: orphan.refId },
          dedupeKey: `llm-refund:${orphan.refId}`,
        });
      } catch {
        // Best-effort: the alert must not hide the run's own result.
      }
    }
  }

  if (result.refunded + result.failed > 0) {
    try {
      await recordAlert({
        level: result.failed > 0 ? 'warn' : 'info',
        source: 'llm-reconcile',
        message: 'AI credit reservation reconciliation refunded orphaned reservations',
        meta: { candidates: result.candidates, refunded: result.refunded, failed: result.failed, settledMeanwhile: result.settledMeanwhile },
        dedupeKey: `llm-reconcile:${new Date().toISOString()}`,
      });
    } catch {
      // Best-effort.
    }
  }
  return result;
}
