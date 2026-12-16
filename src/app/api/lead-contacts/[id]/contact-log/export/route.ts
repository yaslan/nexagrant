import { NextResponse } from 'next/server';

import { auth } from '@/lib/auth';
import { exportLeadContactContactLog } from '@/lib/lead-contact/single-export';

/**
 * GET /api/lead-contacts/{id}/contact-log/export — the contact-log rows of ONE outside person
 * (NG-496, avukat Q3). The administrator only; every export writes an AuditEvent. The path carries
 * one id, and the query string is not read: no parameter widens the answer to several people.
 * The bulk export at /api/contact-log/export stays refused (NG-56).
 *
 * Deliberately NO module or plan gate (`assertModuleAccess('M18')` / PlanEntitlement): an access
 * request under KVKK/GDPR must be answerable even after the tenant turned M18 off or left the plan
 * that includes it. The role check is the only gate (NG-496 fix1, review B4).
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await auth();
  const tenantId = session?.tenantId;
  if (!tenantId || !session?.user?.id) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
  }

  const result = await exportLeadContactContactLog(
    { tenantId, userId: session.user.id, role: session.role },
    id,
  );
  // Literal statuses here: the API error-body guard (tests/api/api-error-body-guard.test.ts) reads
  // each route file and needs to see every non-5xx status in the file itself.
  const headers = { 'Cache-Control': 'no-store' };
  if ('refused' in result) {
    if (result.refused === 'NOT_FOUND') {
      return NextResponse.json({ error: 'not_found' }, { status: 404, headers });
    }
    if (result.refused === 'INVALID_ID') {
      return NextResponse.json({ error: 'invalid_id' }, { status: 400, headers });
    }
    return NextResponse.json({ error: 'forbidden' }, { status: 403, headers });
  }
  return NextResponse.json(result, { status: 200, headers: { 'Cache-Control': 'no-store' } });
}
