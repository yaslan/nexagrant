import { NextRequest, NextResponse } from 'next/server';
import { asRole, can } from '@/lib/rbac';
import { requireTenantApi } from '@/lib/tenant';
import { assertModuleAccess, ModuleAccessError } from '@/lib/modules/access';
import { loadOpenCalls, loadTenantProfile } from '@/modules/m0/server/call-fit-data';
import {
  pageOf,
  parsePaging,
  profileGate,
  scoreOpenCalls,
  unknownKeywords,
} from '@/modules/m0/server/call-fit';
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
 * (NG-628 Faz B). Read only; nothing is stored. Contract: docs/agent-results/NG-628-coe-gnd-5.md §FE.
 *
 * Order of refusal: session (401) → module M0 (403, `assertModuleAccess`) → role (403) → rate limit (429)
 * → paging (400) → profile (409 profile_empty / profile_incomplete). Calls are read only after the profile passes.
 * M0 is "Yakında" today, so the module gate refuses every request with 403 until the owner opens it.
 */
export async function GET(request: NextRequest) {
  const tenant = await requireTenantApi();
  if (!tenant.ok) return tenant.response;

  try {
    await assertModuleAccess('M0');
  } catch (error) {
    if (error instanceof ModuleAccessError) {
      return NextResponse.json({ error: 'forbidden', code: error.reason, module: error.moduleId }, { status: 403 });
    }
    throw error;
  }

  if (!can(asRole(tenant.scope.role), 'search_calls')) {
    return NextResponse.json({ error: 'forbidden', code: 'ROLE' }, { status: 403 });
  }

  const retryAfter = limiter.take(tenant.scope.userId);
  if (retryAfter !== null) {
    return NextResponse.json(
      { success: false, error: 'rate_limited' },
      { status: 429, headers: { 'Retry-After': String(retryAfter) } },
    );
  }

  const url = new URL(request.url);
  const paging = parsePaging(url.searchParams.get('page'), url.searchParams.get('pageSize'));
  if (!paging.ok) {
    return NextResponse.json({ error: 'invalid_paging', field: paging.field }, { status: 400 });
  }

  const profileInput = await loadTenantProfile(tenant.scope.tenantId);
  const gate = profileGate(profileInput);
  if (!gate.ok) {
    if (gate.status === 'profile_incomplete') {
      return NextResponse.json({ error: 'profile_incomplete', missing: gate.missing }, { status: 409 });
    }
    return NextResponse.json({ error: 'profile_empty' }, { status: 409 });
  }

  const now = new Date();
  const calls = await loadOpenCalls(now);
  const { items, recommendedCount } = scoreOpenCalls(gate.profile, calls, now.toISOString());
  const page = pageOf(items, paging.page, paging.pageSize);

  return NextResponse.json({
    asOf: now.toISOString(),
    openCalls: calls.length,
    recommendedCount,
    unknownKeywords: unknownKeywords(gate.profile.keywords),
    page: page.page,
    pageSize: page.pageSize,
    total: page.total,
    totalPages: page.totalPages,
    items: page.items,
  });
}
