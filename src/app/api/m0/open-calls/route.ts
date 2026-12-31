import { NextRequest, NextResponse } from 'next/server';
import { ngGateResponse } from '@/lib/billing/nexagrant/route-gate';
import { readEligibilityChecks } from '@/lib/billing/nexagrant/usage';
import { withTenant } from '@/lib/db';
import { requireTenantApi } from '@/lib/tenant';
import { loadOpenCalls, loadTenantProfile } from '@/modules/m0/server/call-fit-data';
import { callFitRefusal, overloaded, profileRefusal, rateLimited } from '@/modules/m0/server/http';
import {
  listItemOf,
  pageOf,
  parsePaging,
  profileGate,
  scoreOpenCallsQueued,
  unknownKeywords,
} from '@/modules/m0/server/call-fit';
import { hasRoom, takePlace } from '@/modules/m0/server/scoring-queue';
import { UserWindowLimiter } from '@/lib/user-rate-limit';

/**
 * Page requests one user may make per minute (NG-648). Same number and same answer as the calls search
 * (`/api/cagrilar`): a person changes page a few times a minute, a loop does not. Every page is a full
 * scoring pass over the open calls, so the limit bounds the work one user can start.
 * In-process, like the other per-user limits: N instances allow N times the number.
 */
const M0_OPEN_CALLS_PER_USER_PER_MINUTE = 30;
const limiter = new UserWindowLimiter(M0_OPEN_CALLS_PER_USER_PER_MINUTE);

/**
 * GET /api/m0/open-calls?page=1&pageSize=20 — the open calls scored for the signed-in tenant's profile
 * (NG-628 Faz B). Read only; nothing is stored. Contract: docs/agent-results/NG-629-coe-gnd.md §FE.
 *
 * NG-629: on a plan with a monthly check limit, a call not opened this month is sent `locked` (no verdict,
 * score or reasons; `listItemOf`). Reading the list never uses a check; POST ./check does.
 *
 * Order of refusal: session (401) → queue full (503 `overloaded`, NG-695: early, before any module, role, plan, rate or call read, reserves
 * nothing) → module M0 (403, `assertModuleAccess`) → role (403) → plan (403 `ngGateResponse`) → rate limit (429) →
 * paging (400) → queue place (503 `overloaded`, NG-667; the binding check) → profile (409 profile_empty /
 * profile_incomplete). Calls are read only after the queue place and the profile pass.
 * A 503 from the binding check gives back the per-minute allowance the request took; the early 503 never took one.
 * Neither 503 reads a call or uses a monthly check.
 * M0 is "Yakında" today, so the module gate refuses every request with 403 until the owner opens it.
 */
export async function GET(request: NextRequest) {
  const tenant = await requireTenantApi();
  if (!tenant.ok) return tenant.response;

  // NG-695: a full queue answers 503 ahead of the module, role and plan reads below. It reserves nothing and takes no
  // per-minute allowance; the binding check is `takePlace` further down, after those reads.
  if (!hasRoom(tenant.scope.tenantId)) return overloaded();

  const refused =
    (await callFitRefusal(tenant.scope.role)) ??
    (await ngGateResponse(tenant.scope, 'search_calls', 'eligibility_check'));
  if (refused) return refused;

  const at = Date.now();
  const retryAfter = limiter.take(tenant.scope.userId, at);
  if (retryAfter !== null) return rateLimited(retryAfter);

  const url = new URL(request.url);
  const paging = parsePaging(url.searchParams.get('page'), url.searchParams.get('pageSize'));
  if (!paging.ok) {
    return NextResponse.json({ error: 'invalid_paging', field: paging.field }, { status: 400 });
  }

  // NG-667: the place is taken synchronously, before any read of the calls. A full queue is refused here, and the
  // per-minute allowance taken above is given back: the user did nothing wrong.
  // NG-680: the place is also capped per tenant, so one tenant cannot fill the queue for the others.
  const { tenantId } = tenant.scope;
  const leavePlace = takePlace(tenantId);
  if (leavePlace === null) {
    limiter.refund(tenant.scope.userId, at);
    return overloaded();
  }

  // NG-680: a client that goes away while its job waits in the queue gives its place back at once. Only from the
  // queue on: while the profile and call reads run, the place stays until they end (no database work is left
  // uncounted). The queued job is skipped when its turn comes (enqueue), so no CPU work is left behind either.
  const onAbort = (): void => leavePlace();
  try {
    const profileInput = await loadTenantProfile(tenantId);
    const gate = profileGate(profileInput);
    if (!gate.ok) return profileRefusal(gate);

    const now = new Date();
    const calls = await loadOpenCalls(now);
    // NG-664: queued, one call per event-loop turn. No database connection is open while it scores.
    // NG-667: a client that has gone is not scored any further; nothing is sent to it.
    let scored: Awaited<ReturnType<typeof scoreOpenCallsQueued>>;
    request.signal.addEventListener('abort', onAbort, { once: true });
    try {
      scored = await scoreOpenCallsQueued(gate.profile, calls, now.toISOString(), request.signal);
    } catch (error) {
      if (request.signal.aborted) return new NextResponse(null, { status: 499 });
      throw error;
    } finally {
      request.signal.removeEventListener('abort', onAbort);
    }
    const { items, recommendedCount } = scored;
    const page = pageOf(items, paging.page, paging.pageSize);
    const { allowance, opened } = await withTenant(tenantId, (tx) => readEligibilityChecks(tx, tenantId, now));

    return NextResponse.json({
      asOf: now.toISOString(),
      openCalls: calls.length,
      recommendedCount,
      unknownKeywords: unknownKeywords(gate.profile.keywords),
      page: page.page,
      pageSize: page.pageSize,
      total: page.total,
      totalPages: page.totalPages,
      allowance,
      items: page.items.map((item) => listItemOf(item, allowance.limit === null || opened.has(item.identifier))),
    });
  } finally {
    leavePlace();
  }
}
