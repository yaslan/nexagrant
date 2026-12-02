import { describe, expect, test } from 'vitest';
import type { Gate } from '@prisma/client';

import { gateScreenState, type GateScreenInput } from '@/lib/gates/gate-screen';
import { gateMayRun } from '@/lib/gates/transition';
import { asRole, can } from '@/lib/rbac';

/**
 * NG-21: what the G0/G1 gate screens offer. The approve button follows the role (`can`), the
 * order the server action enforces (`gateMayRun`) and the engine's preview; the warning follows
 * the re-approval flag and work recorded before a pass.
 */

const base: GateScreenInput = {
  gate: 'G0',
  stage: 'G0',
  canEvaluate: true,
  previewPassed: true,
  latestPassed: null,
  reapprovalPending: false,
  laterWorkStarted: false,
};

describe('gateMayRun (shared with evaluateOpportunityGate)', () => {
  const cases: Array<[Gate, Gate, boolean, boolean]> = [
    ['G0', 'G0', false, true], // same stage: re-run
    ['G0', 'G1', false, true], // next gate
    ['G0', 'G2', false, false], // skipping a gate
    ['G1', 'G0', false, false], // backwards
    ['G1', 'G0', true, true], // backwards to G0 while re-approval is pending (NG-48)
    ['G2', 'G1', true, false], // re-approval opens G0 only
  ];
  test.each(cases)('stage %s, gate %s, reapproval %s -> %s', (stage, gate, reapproval, expected) => {
    expect(gateMayRun(stage, gate, reapproval)).toBe(expected);
  });
});

describe('gateScreenState: approve button', () => {
  test('authorised role, nothing missing: shown and enabled', () => {
    expect(gateScreenState(base)).toEqual({ showApprove: true, approveDisabled: false, risk: null });
  });

  test('something missing: shown but disabled', () => {
    expect(gateScreenState({ ...base, previewPassed: false })).toMatchObject({ showApprove: true, approveDisabled: true });
  });

  test.each([
    ['TENANT_OWNER', true],
    ['TENANT_ADMIN', true],
    ['PIPELINE_MANAGER', true],
    ['WRITER', false],
    ['MEMBER', false],
    ['GUEST_PARTNER', false],
  ])('role %s sees the button: %s', (role, shown) => {
    const state = gateScreenState({ ...base, canEvaluate: can(asRole(role), 'evaluate_gates') });
    expect(state.showApprove).toBe(shown);
  });

  test('a gate the stage may not run: no button even for an owner', () => {
    expect(gateScreenState({ ...base, gate: 'G0', stage: 'G2' }).showApprove).toBe(false);
  });

  test('G1 from G0: the next gate, shown', () => {
    expect(gateScreenState({ ...base, gate: 'G1', stage: 'G0' }).showApprove).toBe(true);
  });
});

describe('gateScreenState: risky start', () => {
  test('re-approval pending past G0', () => {
    expect(gateScreenState({ ...base, stage: 'G2', reapprovalPending: true }).risk).toBe('reapproval');
  });

  test('re-approval pending while still at G0: no warning, the gate is simply open', () => {
    expect(gateScreenState({ ...base, reapprovalPending: true }).risk).toBeNull();
  });

  test('G0 pass on file but re-approval pending, seat confirmed: warned (K2-1)', () => {
    expect(
      gateScreenState({ ...base, stage: 'G0', latestPassed: true, reapprovalPending: true, laterWorkStarted: true }).risk,
    ).not.toBeNull();
  });

  test('later work before any pass', () => {
    expect(gateScreenState({ ...base, laterWorkStarted: true }).risk).toBe('work_before_pass');
  });

  test('later work after a refusal', () => {
    expect(gateScreenState({ ...base, latestPassed: false, laterWorkStarted: true }).risk).toBe('work_before_pass');
  });

  test('later work after a pass: no warning', () => {
    expect(gateScreenState({ ...base, latestPassed: true, laterWorkStarted: true }).risk).toBeNull();
  });
});
