import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { NG_PLAN_LIMIT_REACHED } from '@/lib/billing/nexagrant/codes';
import { ngGateResponse } from '@/lib/billing/nexagrant/route-gate';
import { takeEligibilityCheck } from '@/lib/billing/nexagrant/usage';
import { withTenant } from '@/lib/db';
import { requireTenantApi } from '@/lib/tenant';
import { UserWindowLimiter } from '@/lib/user-rate-limit';
import { listItemOf, profileGate, scoreOpenCalls } from '@/modules/m0/server/call-fit';
import { loadOpenCalls, loadTenantProfile } from '@/modules/m0/server/call-fit-data';
import { callFitRefusal, profileRefusal, rateLimited } from '@/modules/m0/server/http';
import { refuseForeignOrigin } from '@/lib/request-origin';

/** Same number as the list, counted apart: opening a call does not use up the page requests. */
const limiter = new UserWindowLimiter(30);

const BodySchema = z.object({ identifier: z.string().trim().min(1).max(200) });

/**
 * POST /api/m0/open-calls/check { identifier } — one call's reasoned fit result (NG-629).
 *
 * On a plan with a monthly limit the first opening of a call in an Istanbul month uses one check; the
 * same call again that month is free. Order of refusal: the list's doors, then body (400) → profile (409)
 * → call not open (404) → no check left (403 NG_PLAN_LIMIT_REACHED with the allowance). The result is
 * computed before the check is taken, so a request that has nothing to show never uses one.
 */
export async function POST(request: NextRequest) {
  const foreignRefusal = refuseForeignOrigin(request);
  if (foreignRefusal) return foreignRefusal;
  const tenant = await requireTenantApi();
  if (!tenant.ok) return tenant.response;

  const refused =
    (await callFitRefusal(tenant.scope.role)) ??
    (await ngGateResponse(tenant.scope, 'search_calls', 'eligibility_check'));
  if (refused) return refused;

  const retryAfter = limiter.take(tenant.scope.userId);
  if (retryAfter !== null) return rateLimited(retryAfter);

  const body = BodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: 'invalid_body', field: 'identifier' }, { status: 400 });

  const { tenantId } = tenant.scope;
  const gate = profileGate(await loadTenantProfile(tenantId));
  if (!gate.ok) return profileRefusal(gate);

  const now = new Date();
  const calls = await loadOpenCalls(now, body.data.identifier);
  const item = scoreOpenCalls(gate.profile, calls, now.toISOString()).items[0];
  if (!item) return NextResponse.json({ error: 'call_not_open' }, { status: 404 });

  const { allowed, charged, allowance } = await withTenant(tenantId, (tx) =>
    takeEligibilityCheck(tx, tenantId, item.identifier, now),
  );
  if (!allowed) {
    return NextResponse.json(
      { error: 'Forbidden', code: NG_PLAN_LIMIT_REACHED, feature: 'eligibility_check', allowance },
      { status: 403 },
    );
  }
  return NextResponse.json({ asOf: now.toISOString(), charged, allowance, item: listItemOf(item, true) });
}
