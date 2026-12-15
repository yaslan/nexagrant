import type { ModuleId, ModuleStatus } from '@/lib/modules/types';
import type { ModuleDenyReason } from '@/lib/modules/state-machine';
import { MODULE_UNAVAILABLE_DIGEST } from '@/lib/module-unavailable';

/**
 * NG-559 (REVIEW-NG555-crw5-2 N-2): the gate's refusal class, in a file with no imports that reach
 * the database or the session. Tests import the real class from here, so `instanceof` holds
 * without a hand-written stand-in. `access.ts` re-exports it, so existing imports keep working.
 */
/** Thrown by `assertModuleAccess`, so a caller can tell a gate refusal from a crash. */
export class ModuleAccessError extends Error {
  readonly code = MODULE_UNAVAILABLE_DIGEST;
  /** Kept by Next.js across the action boundary: src/lib/module-unavailable.ts. */
  readonly digest = MODULE_UNAVAILABLE_DIGEST;

  constructor(
    readonly moduleId: ModuleId,
    readonly status: ModuleStatus,
    readonly reason: ModuleDenyReason,
    /** Plans that would lift the refusal, by display name (FO-41). */
    readonly requiredPlans: string[] = [],
  ) {
    super(`Module ${moduleId} is not available (${status}/${reason}).`);
    this.name = 'ModuleAccessError';
  }
}
