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
 *     marker: a delivered result from before it has no marker, and must not be refunded. `before` keeps
 *     an in-flight run out.
 *   • The refund re-checks, under the tenant lock, that no settle or refund row has appeared since the
 *     scan; a result delivered in between keeps its charge.
 *   • Idempotent: once refunded, the reservation has a refund row and is no longer a candidate.
 *   • The scan is per tenant (`withTenant`): CreditLedger is FORCE RLS and is not opened to the
 *     cross-tenant system scope, so an unscoped scan would read 0 rows and report a clean estate.
 */
import { prisma, withTenant } from '@/lib/db';
import { lockTenantCredits, releaseAiReservation } from '@/lib/llm';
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

/**
 * The shortest `before` age a reconcile run accepts (NG-498 B-2). A reservation younger than a live run's
 * longest possible life (MAX_RUN 5 min + 1 min stale claim, M17; the M18 call) may still be delivered, so
 * refunding it can refund a result that is about to be kept. 30 minutes is well above both.
 */
export const MIN_IN_FLIGHT_MINUTES = 30;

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
