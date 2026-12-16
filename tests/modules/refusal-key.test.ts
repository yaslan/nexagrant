import { describe, expect, test } from 'vitest';
import type { ModuleDenyReason } from '@/lib/modules/state-machine';
import { moduleRefusalKey } from '@/lib/modules/refusal-key';

/**
 * NG-559 (REVIEW-NG555-crw5 N-1): one refusal → one text key, for the M1 sender and the M8 button.
 *
 * NG-570: the M8 button shows the code as-is (no second reason→text table). The M8 action keeps its inline
 * ternary, because tests/api/api-error-body-guard treats a helper call on the caught error as a leak; the
 * per-caller pins that the two paths agree live in tests/m8-seat-candidates-form-errors.test.ts and
 * tests/first-message-sender-errors.test.tsx. This file pins the map itself.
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
