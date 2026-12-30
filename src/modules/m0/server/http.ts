/**
 * The doors both M0 call-fit routes share, in this order: module M0 (`assertModuleAccess`), then role.
 * `null` lets the request on. The plan gate (`ngGateResponse`) follows in each route file, where
 * bindings.test.ts reads it.
 */
import { NextResponse } from 'next/server';
import { internalError } from '@/lib/api-error';
import { assertModuleAccess, ModuleAccessError } from '@/lib/modules/access';
import { asRole, can } from '@/lib/rbac';
import type { ProfileGate } from '@/modules/m0/server/call-fit';

export async function callFitRefusal(role: string): Promise<NextResponse | null> {
  try {
    await assertModuleAccess('M0');
  } catch (error) {
    if (error instanceof ModuleAccessError) {
      return NextResponse.json({ error: 'forbidden', code: error.reason, module: error.moduleId }, { status: 403 });
    }
    throw error;
  }
  if (!can(asRole(role), 'search_calls')) {
    return NextResponse.json({ error: 'forbidden', code: 'ROLE' }, { status: 403 });
  }
  return null;
}

export function rateLimited(retryAfter: number): NextResponse {
  return NextResponse.json(
    { success: false, error: 'rate_limited' },
    { status: 429, headers: { 'Retry-After': String(retryAfter) } },
  );
}

/**
 * NG-667: the queue has no free place. Sent before the call list is read; the caller gives back the per-minute
 * allowance it took. Retry-After: the slowest request of a full queue (450 concurrent round) took 6195 ms to
 * answer, so 7 s covers the measured drain (docs/agent-results/NG-667-coe-gnd-2.md).
 */
export const OVERLOADED_RETRY_AFTER_SECONDS = 7;

export function overloaded(): NextResponse {
  return internalError(
    { error: 'overloaded' },
    { status: 503, headers: { 'Retry-After': String(OVERLOADED_RETRY_AFTER_SECONDS) } },
  );
}

/** The 409 of a profile that cannot be scored. */
export function profileRefusal(gate: Extract<ProfileGate, { ok: false }>): NextResponse {
  if (gate.status === 'profile_incomplete') {
    return NextResponse.json({ error: 'profile_incomplete', missing: gate.missing }, { status: 409 });
  }
  return NextResponse.json({ error: 'profile_empty' }, { status: 409 });
}
