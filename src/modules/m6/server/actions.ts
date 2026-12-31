'use server';

import { revalidatePath } from 'next/cache';

import { withTenant } from '@/lib/db';
import { requireTenantAction } from '@/lib/tenant';
import { asRole, can } from '@/lib/rbac';
import { assertModuleAccess } from '@/lib/modules/access';
import { passesExpertOpportunityGate } from '@/lib/expert-assignment/server/access';
import { generateCompletion, lockTenantCredits, settleAiReservation } from '@/lib/llm';
import { AiOutputSaveUnconfirmedError } from '@/lib/ai-refund-note';
import { notKeptRefusal, refundNotKeptAnswer } from '@/lib/ai-output-refund';
import { separatedPrompt } from '@/lib/ai/prompts';
import { promptLocale } from '@/lib/ai/prompts/locale';

import { ProposalTextMissingError } from '../proposal-text-missing';
import { MAX_PROPOSAL_TEXT_CHARS, ProposalTooLongError } from '../proposal-too-long';
import { readProposalText } from './proposal-text';
import {
  getPanelScoresForProposal,
  updateEvaluationScore,
  type PanelScoreQueryResult,
} from './scoring';
import {
  aiEvaluationSchema,
  calibrateEsrSchema,
  EvaluationInputError,
  EvaluationNotFoundError,
  idSchema,
  parseOrThrow,
  saveEvaluationSchema,
  saveHumanEvaluationSchema,
  type AiEvaluationResult,
} from './validation';

/**
 * M6 Evaluator Lens — server actions.
 *
 * Two invariants hold for every action in this file.
 *
 * 1. `tenantId`/`userId` come from the session (`requireTenantAction`), never from
 *    arguments. A server action is a public POST endpoint, so a caller that named its
 *    own tenant could write into another workspace and charge its credits.
 * 2. Every query runs inside `withTenant(...)` so the RLS policies apply, and every
 *    lookup by a guessable id is additionally matched on `tenantId`.
 *
 * Failures are *thrown*, not logged and swallowed. These actions previously answered
 * `console.warn` + a normal return on a DB error, so the form reported a save that had
 * not happened.
 *
 * Input shapes and the error types live in ./validation.ts — a `'use server'` module may
 * only export async functions.
 */

const EVALUATION_PATH = '/[workspace]/opportunities/[id]/evaluations';
const PROPOSAL_PATH = '/[workspace]/proposals/[id]';

/** `revalidatePath` throws outside a request scope (build, unit test); that is not a save failure. */
function revalidateQuietly(path: string) {
  try {
    revalidatePath(path, 'page');
  } catch {
    // no request store — nothing to revalidate
  }
}

// ───────────────────────────── AI single-reader lens ─────────────────────────────

/**
 * Run the AI reader over an opportunity and record the result.
 *
 * There is deliberately no scored fallback. The previous version kept a literal
 * `{ excellence: 4.2, impact: 4.0, implementation: 3.8, ... }` object and persisted it
 * whenever the model call or the JSON parse failed — an invented score, written to the
 * database and shown to the user as an assessment of their proposal. CLAUDE.md §7 says
 * every number on screen traces to a record; a fabricated one cannot. A failed call now
 * fails, and the caller reports it.
 *
 * The same rule covers the input. The model used to receive only the opportunity id, so
 * every mark was invented without the proposal being read (NG-98). With no text to read
 * there is no call and no charge.
 */
export async function generateAiEvaluation(opportunityId: string): Promise<AiEvaluationResult> {
  const oppId = parseOrThrow(idSchema, opportunityId);
  // Module gate: refuse before any side effect — an LLM call writes AiUsageLog
  // and debits CreditLedger, so a closed module checked later still costs credits.
  await assertModuleAccess('M6');
  const { tenantId, userId } = await requireTenantAction({ can: 'edit_proposal' });
  const locale = await promptLocale();

  // Everything that can refuse runs before the model: `generateText` is what writes
  // AiUsageLog and debits CreditLedger. No transaction stays open across the call.
  const proposal = await withTenant(tenantId, async (tx) => {
    // The opportunity must belong to the session tenant; its id is guessable.
    const opp = await tx.opportunity.findFirst({
      where: { id: oppId, tenantId },
      select: { id: true },
    });
    if (!opp) throw new EvaluationNotFoundError(`Opportunity ${oppId} not found in this workspace.`);
    return readProposalText(tx, tenantId, oppId);
  });
  if (!proposal) throw new ProposalTextMissingError(oppId);
  if (proposal.text.length > MAX_PROPOSAL_TEXT_CHARS) {
    throw new ProposalTooLongError(oppId, proposal.text.length);
  }

  // NG-698: the credit is reserved before the call and settled only with the saved evaluation. An
  // answer that is not a valid evaluation, or that is not saved, is refunded through the reservation.
  const call = { tenantId, module: 'M6', purpose: 'evaluation' };
  const completion = await generateCompletion({
    ...call,
    userId,
    settleByCaller: true,
    ...separatedPrompt(
      'm6/evaluation',
      {},
      { proposal_source: proposal.source, proposal_text: proposal.text },
      locale
    ),
  });
  const openReservation = completion.openReservation;
  const refuse = async (error: Error): Promise<never> => {
    const outcome = await refundNotKeptAnswer(call, openReservation);
    console.warn(`[M6 generateAiEvaluation] no evaluation recorded: ${error.message}; credit ${outcome}`);
    throw notKeptRefusal(outcome, error.message);
  };

  let raw: unknown;
  try {
    raw = JSON.parse(completion.text.replace(/```json/g, '').replace(/```/g, '').trim());
  } catch {
    return refuse(new EvaluationInputError('The AI reader did not return valid JSON; no evaluation was recorded.'));
  }

  let parsed: AiEvaluationResult;
  try {
    parsed = parseOrThrow(aiEvaluationSchema, raw);
  } catch (e) {
    return refuse(e instanceof Error ? e : new Error(String(e)));
  }

  // NG-698 review B-1: the id of the row this transaction created, known even if the COMMIT
  // acknowledgement is lost afterwards (the settle row then exists too).
  // `writesDone`: set by the transaction's last statement (NG-698 2nd review; see M10).
  const saved: { id?: string; writesDone?: boolean } = {};
  try {
    await withTenant(tenantId, async (tx) => {
      const created = await tx.evaluation.create({
        data: {
          tenantId,
          opportunityId: oppId,
          userId,
          readerType: 'AI',
          status: 'completed',
          excellence: parsed.excellence,
          impact: parsed.impact,
          implementation: parsed.implementation,
          weaknesses: {
            strengths: parsed.strengths,
            weaknesses: parsed.weaknesses,
            recommendations: parsed.recommendations,
            // Which text these marks rest on. Rows from before NG-98 have no such key:
            // that is how a score produced without reading anything is told apart.
            proposalSource: proposal.source,
          },
        },
      });
      saved.id = created.id;
      if (openReservation) {
        await lockTenantCredits(tx, tenantId);
        await settleAiReservation(tx, { tenantId, module: call.module, refId: openReservation });
      }
      saved.writesDone = true;
    });
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    const outcome = await refundNotKeptAnswer(call, openReservation, saved.writesDone === true);
    if (outcome === 'already-saved') {
      // The evaluation is committed; only the acknowledgement was lost. Answer with the saved result.
      const id = saved.id;
      const row = id
        ? await withTenant(tenantId, (tx) => tx.evaluation.findFirst({ where: { id, tenantId }, select: { id: true } })).catch(() => null)
        : null;
      if (!row) throw new AiOutputSaveUnconfirmedError('evaluation committed but could not be read back');
      console.warn(`[M6 generateAiEvaluation] commit acknowledgement lost; the saved evaluation is returned: ${error.message}`);
      revalidateQuietly(EVALUATION_PATH);
      return parsed;
    }
    console.warn(`[M6 generateAiEvaluation] no evaluation recorded: ${error.message}; credit ${outcome}`);
    throw notKeptRefusal(outcome, error.message);
  }

  revalidateQuietly(EVALUATION_PATH);
  return parsed;
}

// ──────────────────────────── Human single-reader lens ───────────────────────────

export async function saveHumanEvaluation(data: {
  opportunityId: string;
  excellence: number;
  impact: number;
  implementation: number;
  weaknesses?: string[];
  strengths?: string[];
}): Promise<{ id: string }> {
  const input = parseOrThrow(saveHumanEvaluationSchema, data);
  // Module gate: refuse before any side effect — an LLM call writes AiUsageLog
  // and debits CreditLedger, so a closed module checked later still costs credits.
  await assertModuleAccess('M6');
  const { tenantId, userId } = await requireTenantAction({ can: 'edit_proposal' });

  const created = await withTenant(tenantId, async (tx) => {
    const opp = await tx.opportunity.findFirst({
      where: { id: input.opportunityId, tenantId },
      select: { id: true },
    });
    if (!opp) {
      throw new EvaluationNotFoundError(`Opportunity ${input.opportunityId} not found in this workspace.`);
    }

    return tx.evaluation.create({
      data: {
        tenantId,
        opportunityId: input.opportunityId,
        userId,
        readerType: 'HUMAN',
        status: 'completed',
        excellence: input.excellence,
        impact: input.impact,
        implementation: input.implementation,
        weaknesses: {
          strengths: input.strengths,
          weaknesses: input.weaknesses,
        },
      },
      select: { id: true },
    });
  });

  revalidateQuietly(EVALUATION_PATH);
  return created;
}

export async function calibrateESR(evaluationId: string, actualScore: number): Promise<{ calibration: number }> {
  const input = parseOrThrow(calibrateEsrSchema, { evaluationId, actualScore });
  // Module gate: refuse before any side effect — an LLM call writes AiUsageLog
  // and debits CreditLedger, so a closed module checked later still costs credits.
  await assertModuleAccess('M6');
  const { tenantId } = await requireTenantAction({ can: 'edit_proposal' });

  const calibration = await withTenant<number>(tenantId, async (tx) => {
    // Scoped read: an evaluation id from another tenant must not resolve here.
    const ev = await tx.evaluation.findFirst({
      where: { id: input.evaluationId, tenantId },
      select: { id: true, excellence: true, impact: true, implementation: true },
    });
    if (!ev) {
      throw new EvaluationNotFoundError(`Evaluation ${input.evaluationId} not found in this workspace.`);
    }

    const predictedTotal = ev.excellence + ev.impact + ev.implementation;
    const value = Number((predictedTotal - input.actualScore).toFixed(2));

    await tx.evaluation.update({ where: { id: ev.id }, data: { calibration: value } });
    return value;
  });

  revalidateQuietly(EVALUATION_PATH);
  return { calibration };
}

// ────────────────────────────────── Panel lens ───────────────────────────────────

/**
 * Record the signed-in reviewer's marks on a PANEL evaluation.
 *
 * The scores are written against *this user's* Reviewer row. The previous version wrote
 * them against `evaluation.reviewers[0]` — whoever happened to be seated first — so a
 * second reviewer's submission silently overwrote the first reviewer's marks and the
 * panel average was computed from one opinion counted twice.
 */
export async function saveEvaluation(data: {
  evaluationId: string;
  proposalId: string;
  scores: Record<string, number>;
}): Promise<{ avgScore: number | null }> {
  const input = parseOrThrow(saveEvaluationSchema, data);
  // Module gate: refuse before any side effect — an LLM call writes AiUsageLog
  // and debits CreditLedger, so a closed module checked later still costs credits.
  await assertModuleAccess('M6');
  const { tenantId, userId, role } = await requireTenantAction({ can: 'contribute_assigned' });

  const avgScore = await withTenant<number | null>(tenantId, async (tx) => {
    const evaluation = await tx.evaluation.findFirst({
      where: { id: input.evaluationId, tenantId, proposalId: input.proposalId },
      include: { reviewers: true, criteria: true },
    });
    if (!evaluation) {
      throw new EvaluationNotFoundError(`Evaluation ${input.evaluationId} not found in this workspace.`);
    }

    const reviewer = evaluation.reviewers.find(
      (r: typeof evaluation.reviewers[0]) => r.userId === userId,
    );
    if (!reviewer) {
      throw new EvaluationNotFoundError('You are not seated as a reviewer on this evaluation.');
    }

    // NG-61 design §2.3: an EXPERT scores only on an opportunity assigned to it; the seat alone
    // does not do. Other roles pass untouched and cost no extra query.
    const mayScore = await passesExpertOpportunityGate(tx, {
      tenantId,
      userId,
      role,
      opportunity: async () =>
        (
          await tx.proposal.findFirst({
            where: { id: input.proposalId, tenantId },
            select: { opportunityId: true },
          })
        )?.opportunityId ?? null,
    });
    if (!mayScore) {
      throw new EvaluationNotFoundError('You are not seated as a reviewer on this evaluation.');
    }

    for (const [name, score] of Object.entries(input.scores)) {
      const criterion = evaluation.criteria.find(
        (c: typeof evaluation.criteria[0]) => c.name === name,
      );
      if (!criterion) {
        throw new EvaluationInputError(`Unknown criterion for this evaluation: ${name}`);
      }

      await tx.score.upsert({
        where: { reviewerId_criterionId: { reviewerId: reviewer.id, criterionId: criterion.id } },
        create: {
          tenantId,
          reviewerId: reviewer.id,
          criterionId: criterion.id,
          score,
          submittedAt: new Date(),
        },
        update: { score, submittedAt: new Date() },
      });
    }

    await tx.reviewer.update({ where: { id: reviewer.id }, data: { status: 'completed' } });

    await updateEvaluationScore(tx, evaluation.id, tenantId);

    // The evaluation is completed only once every seated reviewer has submitted.
    const pending = await tx.reviewer.count({
      where: { evaluationId: evaluation.id, tenantId, status: { not: 'completed' } },
    });
    await tx.evaluation.update({
      where: { id: evaluation.id },
      data: { status: pending === 0 ? 'completed' : 'in-progress' },
    });

    const refreshed = await tx.evaluation.findFirst({
      where: { id: evaluation.id, tenantId },
      select: { avgScore: true },
    });
    return refreshed?.avgScore ?? null;
    // NG-432: app.user_id, so the expert_self policies narrow an EXPERT here even without the gate.
  }, { userId });

  revalidateQuietly(PROPOSAL_PATH);
  // NG-64 review 3 E-1 (K-577556): the recomputed average is built from every seated
  // reviewer's marks. A guest reviewer saves on their own seat but sees only their own
  // marks, and a server action's return value reaches the browser whatever the form
  // does with it — so only a role that reads the panel gets the number.
  return { avgScore: can(asRole(role), 'view_proposal') ? avgScore : null };
}

/**
 * Panel scores for one proposal, for the dashboard.
 *
 * This exists because the dashboard used to import `prisma` into a `'use client'`
 * component and query the database from a `useEffect` — which cannot run in a browser —
 * and took `tenantId` as a prop from the client, which would have been a cross-tenant
 * read had it run at all. The tenant now comes from the session.
 */
export async function listPanelScores(proposalId: string): Promise<PanelScoreQueryResult[]> {
  const propId = parseOrThrow(idSchema, proposalId);
  // Module gate: refuse before any side effect — an LLM call writes AiUsageLog
  // and debits CreditLedger, so a closed module checked later still costs credits.
  await assertModuleAccess('M6');
  // NG-64 review R-1 (K-577556): every row averages all reviewers' marks, so a
  // guest reviewer (contribute_assigned only) is refused here, before any read —
  // the panel page hides the table, but this action is callable on its own.
  const { tenantId } = await requireTenantAction({ readOnly: true, can: 'view_proposal' });

  return withTenant(tenantId, async (tx) => {
    const proposal = await tx.proposal.findFirst({
      where: { id: propId, tenantId },
      select: { id: true },
    });
    if (!proposal) {
      throw new EvaluationNotFoundError(`Proposal ${propId} not found in this workspace.`);
    }
    return getPanelScoresForProposal(tx, tenantId, propId);
  });
}
