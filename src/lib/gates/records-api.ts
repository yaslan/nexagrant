/**
 * The two gates the NG-34 record routes pass: a tenant session (a write also refuses an ended
 * pilot) and the role. A refusal is a response the route returns as is, `{ error: code }`.
 */
import { NextResponse } from 'next/server';

import { assertModuleWrite, ModuleAccessError } from '@/lib/modules/access';
import type { ModuleId } from '@/lib/modules/types';
import { asRole, can, type Action } from '@/lib/rbac';
import { requireTenantApi, type TenantScope } from '@/lib/tenant';

export type RecordsApiError =
  | 'unauthorized'
  | 'pilot_expired'
  | 'forbidden_role'
  | 'not_found'
  | 'invalid_body'
  // NG-391: a budget share entered for a member who no longer holds the seat.
  | 'seat_member_changed';

// A union of literals, not a bare number: tests/api/api-error-body-guard.test.ts proves a
// response is not a server error from a status it can read.
export function refuse(error: RecordsApiError, status: 400 | 401 | 403 | 404 | 409) {
  return NextResponse.json({ error }, { status });
}

export type RecordsGate = { ok: true; scope: TenantScope } | { ok: false; response: NextResponse };

export async function gateRecords(action: Action, mode: 'read' | 'write'): Promise<RecordsGate> {
  const tenant = await requireTenantApi({ write: mode === 'write' });
  if (!tenant.ok) {
    const pilot = tenant.response.status === 403;
    return { ok: false, response: refuse(pilot ? 'pilot_expired' : 'unauthorized', pilot ? 403 : 401) };
  }
  if (!can(asRole(tenant.scope.role), action)) return { ok: false, response: refuse('forbidden_role', 403) };
  return { ok: true, scope: tenant.scope };
}

/**
 * NG-666: the module gate of a record write, called after `gateRecords` (role) and before the write.
 * `null` lets the request on; the refusal has the shape every other module refusal has. Kept out of
 * `gateRecords` because `/api/org-readiness` shares that and belongs to no module.
 */
export async function moduleWriteRefusal(moduleId: ModuleId): Promise<NextResponse | null> {
  try {
    await assertModuleWrite(moduleId);
    return null;
  } catch (error) {
    if (error instanceof ModuleAccessError) {
      return NextResponse.json({ error: 'forbidden', code: error.reason, module: error.moduleId }, { status: 403 });
    }
    throw error;
  }
}

/** A body that is not JSON reads as `undefined`, which every input schema refuses. */
export function readJson(req: Request): Promise<unknown> {
  return req.json().catch(() => undefined);
}
