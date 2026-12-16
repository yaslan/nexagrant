import type { Gate } from '@prisma/client';

import { gateMayRun } from './transition';

/**
 * NG-21 — what a G0/G1 gate screen offers, from facts the server already read.
 *
 * No gate rule lives here. Whether anything is missing is the engine's answer (`previewGate` in
 * ./evaluate.ts); whether the gate may run at this stage is `gateMayRun` (./transition.ts), the
 * same function the server action refuses with. This file only combines those answers with the
 * role, so the screen and its unit tests read one decision.
 */

export type GateScreenInput = {
  gate: Extract<Gate, 'G0' | 'G1'>;
  stage: Gate;
  /** `can(role, 'evaluate_gates')`, from src/lib/rbac.ts. */
  canEvaluate: boolean;
  /** `previewGate(...).passed`: the engine found nothing missing. */
  previewPassed: boolean;
  /** The latest decision on file for this gate: `true` pass, `false` refusal, `null` none. */
  latestPassed: boolean | null;
  /** `Opportunity.g0ReapprovalRequiredAt !== null` (NG-48). */
  reapprovalPending: boolean;
  /**
   * Work recorded for the stage after this gate (G0: a consortium seat). The page reads it; this
   * file does not decide what counts as work beyond the boolean it is handed.
   */
  laterWorkStarted: boolean;
};

/**
 * Why the screen warns about a start before the gate:
 *   - `reapproval`: the call changed after G0 was decided and the opportunity already stands past
 *     G0, so the later stages rest on a G0 decision that no longer holds (NG-48);
 *   - `work_before_pass`: this gate has no pass on file and work for the next stage is recorded.
 */
export type RiskyStart = 'reapproval' | 'work_before_pass';

export type GateScreenState = {
  /** The approve button is rendered at all: the role may evaluate gates and the gate may run now. */
  showApprove: boolean;
  /** Rendered but off: the engine still lists something missing. */
  approveDisabled: boolean;
  risk: RiskyStart | null;
};

export function gateScreenState(input: GateScreenInput): GateScreenState {
  const showApprove = input.canEvaluate && gateMayRun(input.stage, input.gate, input.reapprovalPending);
  return {
    showApprove,
    approveDisabled: !input.previewPassed,
    risk: riskyStart(input),
  };
}

function riskyStart(input: GateScreenInput): RiskyStart | null {
  if (input.reapprovalPending && input.stage !== 'G0') return 'reapproval';
  // A pass on file stops holding while re-approval is pending (NG-48, K2-1).
  const passHolds = input.latestPassed === true && !input.reapprovalPending;
  if (!passHolds && input.laterWorkStarted) return 'work_before_pass';
  return null;
}
