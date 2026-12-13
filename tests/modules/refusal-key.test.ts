import { describe, expect, test } from 'vitest';
import type { ModuleDenyReason } from '@/lib/modules/state-machine';
import { moduleRefusalKey } from '@/lib/modules/refusal-key';

/**
 * NG-559 (REVIEW-NG555-crw5 N-1): one refusal → one text key, for the M1 sender and the M8 button.
 *
 * The M8 action keeps its inline `e.reason === 'READ_ONLY_PLAN' ? ... : ...` (tests/api/api-error-body-guard
 * treats any value built from the caught error as a leak, even an enum lookup). This file pins that inline
 * rule to the shared helper, so the two cannot drift apart.
 */
const GATE_REASONS: ModuleDenyReason[] = [
  'MODULE_OFF',
  'DEV_INTERNAL_ONLY',
  'PILOT_MANAGERS_ONLY',
  'PLAN_UPGRADE_REQUIRED',
  'COMING_SOON',
  'READ_ONLY_PLAN',
];

describe('moduleRefusalKey', () => {
  test.each(GATE_REASONS)('%s has the key the M8 button uses for it', (reason) => {
    const m8Button = reason === 'READ_ONLY_PLAN' ? 'readOnlyPlan' : 'moduleOff';
    expect(moduleRefusalKey(reason)).toBe(m8Button);
  });

  test('COMING_SOON, PILOT_MANAGERS_ONLY and DEV_INTERNAL_ONLY are a module refusal, not "generic"', () => {
    expect(moduleRefusalKey('COMING_SOON')).toBe('moduleOff');
    expect(moduleRefusalKey('PILOT_MANAGERS_ONLY')).toBe('moduleOff');
    expect(moduleRefusalKey('DEV_INTERNAL_ONLY')).toBe('moduleOff');
  });

  test('a reason that is not a module refusal has no key', () => {
    expect(moduleRefusalKey('blocked')).toBeNull();
    expect(moduleRefusalKey('toString')).toBeNull();
    expect(moduleRefusalKey('NO_TENANT')).toBeNull();
  });
});
