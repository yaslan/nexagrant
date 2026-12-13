import type { ModuleDenyReason } from '@/lib/modules/state-machine';

/**
 * NG-559 (REVIEW-NG555-crw5 N-1): the one answer to "why was the module refused?", shared by the
 * M1 first-message sender and the M8 matching button. Both used to map the same refusal codes to
 * different texts: COMING_SOON, PILOT_MANAGERS_ONLY and DEV_INTERNAL_ONLY were "moduleOff" in one
 * and "generic" in the other.
 *
 * Client-safe: type imports only, so a client component may import it.
 */
export type ModuleRefusalKey = 'moduleOff' | 'readOnlyPlan';

/**
 * Every refusal a `ModuleAccessError` can carry. NOT_AUTHENTICATED and NO_TENANT are not here:
 * `assertModuleAccess` turns NO_TENANT into a TenantScopeError, and an unauthenticated caller never
 * reaches the gate. The `Record` makes a new reason a compile error until it is mapped.
 */
type GateRefusal = Exclude<ModuleDenyReason, 'NOT_AUTHENTICATED' | 'NO_TENANT'>;

const REFUSAL_KEY: Record<GateRefusal, ModuleRefusalKey> = {
  MODULE_OFF: 'moduleOff',
  DEV_INTERNAL_ONLY: 'moduleOff',
  PILOT_MANAGERS_ONLY: 'moduleOff',
  PLAN_UPGRADE_REQUIRED: 'moduleOff',
  COMING_SOON: 'moduleOff',
  READ_ONLY_PLAN: 'readOnlyPlan',
};

/** The refusal's text key, or `null` when the reason is not a module refusal. */
export function moduleRefusalKey(reason: string): ModuleRefusalKey | null {
  return Object.prototype.hasOwnProperty.call(REFUSAL_KEY, reason) ? REFUSAL_KEY[reason as GateRefusal] : null;
}
