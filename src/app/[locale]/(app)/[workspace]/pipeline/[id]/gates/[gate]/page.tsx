import { notFound } from 'next/navigation';
import type { Gate } from '@prisma/client';

import { withTenant } from '@/lib/db';
import { requireTenantPageRole } from '@/lib/page-role';
import { moduleGate } from '@/lib/modules/guard';
import { asRole, can } from '@/lib/rbac';
import { GateOpportunityNotFoundError, previewGate } from '@/lib/gates/evaluate';
import { gateScreenState } from '@/lib/gates/gate-screen';
import { loadG1ConsortiumInputs, readG1BudgetShares } from '@/lib/gates/g1-consortium';
import { getInternalApproval, getOwnReadiness } from '@/lib/gates/readiness-records';
import { computeG0ForOpportunity } from '@/lib/scoring/g0-compute';
import { DEFAULT_GATE_RULES } from '@/lib/scoring/defaults';

import { GateScreenClient, type G0Facts, type G1Facts, type GateScreenView } from './client';

type ScreenGate = Extract<Gate, 'G0' | 'G1'>;

function isScreenGate(value: string): value is ScreenGate {
  return value === 'G0' || value === 'G1';
}

type OpportunityRow = {
  id: string;
  title: string;
  stage: Gate;
  g0ReapprovalRequiredAt: Date | null;
};

/**
 * NG-21 — the G0 and G1 gate screens (spec §12).
 *
 * Each screen lists what still stands between the opportunity and a pass, offers the approve
 * button to a role that may evaluate gates, and warns when work has started before the gate.
 *
 * The list is the engine's own answer: `previewGate` runs `evaluate.ts` with every write left out,
 * so nothing is filed on a page view and the screen holds no copy of a rule. Approving is the
 * existing `evaluateOpportunityGate` action, which runs the gate again and files the decision.
 *
 * The records the engine does not decide on yet (EU Login, LEAR, the participation decision at
 * G0; NDA, budget threshold and partner withdrawal at G1, NG-33) are shown with their state and
 * marked "rule pending": the screen reports them, it does not let them hold the button.
 */
export default async function GateScreenPage({
  params,
}: {
  params: Promise<{ locale: string; workspace: string; id: string; gate: string }>;
}) {
  const { locale, workspace, id, gate } = await params;
  // The role door comes first (NG-277): nothing, not even the gate name check, runs before it.
  const { tenantId, role } = await requireTenantPageRole(locale, 'view_proposal');
  if (!isScreenGate(gate)) notFound();
  const locked = await moduleGate('M5', locale);
  if (locked) return locked;

  const opp = await withTenant<OpportunityRow | null>(tenantId, (tx) =>
    tx.opportunity.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { id: true, title: true, stage: true, g0ReapprovalRequiredAt: true },
    }),
  );
  if (!opp) notFound();

  let preview;
  try {
    preview = await previewGate(id, gate, tenantId);
  } catch (err) {
    if (err instanceof GateOpportunityNotFoundError) notFound();
    throw err;
  }

  const latest = await withTenant<{ passed: boolean; decidedAt: Date } | null>(tenantId, (tx) =>
    tx.gateDecision.findFirst({
      where: { tenantId, opportunityId: id, gate, deletedAt: null },
      orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
      select: { passed: true, decidedAt: true },
    }),
  );

  let g0: G0Facts | null = null;
  let g1: G1Facts | null = null;
  let laterWorkStarted = false;

  if (gate === 'G0') {
    const [computation, confirmedSeats] = await withTenant(tenantId, async (tx) => [
      await computeG0ForOpportunity(tx, tenantId, id),
      await tx.consortiumSeat.count({ where: { tenantId, opportunityId: id, status: 'CONFIRMED' } }),
    ] as const);
    const [readiness, approval] = await Promise.all([
      getOwnReadiness({ tenantId }),
      getInternalApproval({ tenantId }, id),
    ]);
    // A confirmed partner is a commitment made for the next stage (consortium, G1).
    laterWorkStarted = confirmedSeats > 0;
    const viewer = asRole(role);
    g0 = {
      score: computation?.score ?? null,
      minScore: DEFAULT_GATE_RULES.G0.minScore,
      readiness: { pic: readiness.pic, euLogin: readiness.euLogin, lear: readiness.lear },
      participationApproved: approval?.approved ?? false,
      participationDecidedAt: approval?.approvedAt ?? null,
      // The form's "Karar tarihi" is the council decision date, not the approval date.
      participationDecisionAt: approval?.decisionAt ?? null,
      participationRef: approval?.decisionRef ?? null,
      cofinancingCents: approval?.cofinancingCents ?? null,
      currency: approval?.currency ?? 'EUR',
      canWriteReadiness: can(viewer, 'manage_users'),
      canWriteApproval: can(viewer, 'approve_dual_approval'),
      picSettingsHref: `/${locale}/${workspace}/settings/profile`,
      topicStatsHref: `/${locale}/admin/topic-stats`,
    };
  } else {
    const inputs = await withTenant(tenantId, async (tx) => {
      const seatIds = (
        await tx.consortiumSeat.findMany({ where: { tenantId, opportunityId: id }, select: { id: true } })
      ).map((s) => s.id);
      const shares = await readG1BudgetShares(tx, tenantId, seatIds);
      return { loaded: await loadG1ConsortiumInputs(tx, tenantId, id, shares) };
    });
    if (!inputs.loaded) notFound();
    g1 = {
      seatsTotal: inputs.loaded.seats.length,
      seatsFilled: inputs.loaded.seats.filter((s) => s.filled).length,
      criticalSeats: inputs.loaded.criticalSeatsCount,
      unfilledCriticalRoles: inputs.loaded.unfilledCriticalRoles,
      criticalRolesWithoutBackup: inputs.loaded.criticalRolesWithoutBackup,
      criticalRolesWithoutLoi: inputs.loaded.criticalRolesWithoutLoi,
      letterOfIntentRequired: inputs.loaded.letterOfIntentRequired,
      criticalRolesWithoutAgreedShare: inputs.loaded.criticalRolesWithoutAgreedShare ?? [],
      budgetShareRequired: inputs.loaded.budgetShareRequired,
    };
  }

  const reapprovalPending = opp.g0ReapprovalRequiredAt !== null;
  const state = gateScreenState({
    gate,
    stage: opp.stage,
    canEvaluate: can(asRole(role), 'evaluate_gates'),
    previewPassed: preview.passed,
    latestPassed: latest?.passed ?? null,
    reapprovalPending,
    laterWorkStarted,
  });

  const view: GateScreenView = {
    opportunityId: opp.id,
    title: opp.title,
    stage: opp.stage,
    gate,
    passed: preview.passed,
    reasons: preview.reasonDetails ?? [],
    latest: latest ? { passed: latest.passed, decidedAt: latest.decidedAt.toISOString() } : null,
    state,
  };

  const base = `/${locale}/${workspace}/pipeline/${opp.id}`;
  return <GateScreenClient view={view} g0={g0} g1={g1} detailHref={base} gatesHref={`${base}/gates`} />;
}
