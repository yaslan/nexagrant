/**
 * NG-50 (BE-16) — GET /api/cordis/similar-projects: who gets in, what input is
 * refused before any query, and that the empty cases are a 200 warning, not an
 * error. The ranking itself runs against Postgres in
 * tests/cordis-similar-projects.live.test.ts.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const db = vi.hoisted(() => ({ queryRaw: vi.fn() }));
vi.mock('@/lib/db', () => ({ prisma: { $queryRaw: db.queryRaw } }));

const auth = vi.hoisted(() => ({ check: vi.fn(), ng: vi.fn() }));
vi.mock('@/lib/cordis-api-auth', () => ({ authenticateCordisRequest: auth.check }));
vi.mock('@/lib/billing/nexagrant/route-gate', () => ({ ngGateResponse: auth.ng }));

const lib = vi.hoisted(() => ({ find: vi.fn() }));
vi.mock('@/lib/k2-cordis/similar-projects', () => ({
  findSimilarFundedProjects: lib.find,
  SIMILAR_PROJECT_FRAMEWORKS: ['HORIZON', 'H2020'],
}));

import { GET } from '@/app/api/cordis/similar-projects/route';

const TOPIC = { identifier: 'HORIZON-CL5-2026-D4-01', title: 'Innovation Ecosystems', keywords: [], description: null };
const call = (qs: string) => GET(new NextRequest(`http://localhost/api/cordis/similar-projects${qs}`));

beforeEach(() => {
  db.queryRaw.mockReset().mockResolvedValue([TOPIC]);
  auth.check.mockReset().mockResolvedValue({ authenticated: true, session: { tenantId: 't1', role: 'member' } });
  auth.ng.mockReset().mockResolvedValue(null);
  lib.find.mockReset().mockResolvedValue({ status: 'ok', topicIdentifier: TOPIC.identifier, minimum: 5, data: [] });
});

describe('/api/cordis/similar-projects doors', () => {
  test('passes the similar_projects feature to the CORDIS door', async () => {
    await call('?topic=HORIZON-CL5-2026-D4-01');
    expect(auth.check).toHaveBeenCalledWith(expect.anything(), { action: 'view_partner_search', feature: 'similar_projects' });
    expect(auth.ng).toHaveBeenCalledWith({ tenantId: 't1', role: 'member' }, 'view_partner_search', 'similar_projects');
  });

  test('a refused caller gets the door response and no query runs', async () => {
    auth.check.mockResolvedValue({ authenticated: false, errorResponse: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) });
    const res = await call('?topic=HORIZON-CL5-2026-D4-01');
    expect(res.status).toBe(401);
    expect(db.queryRaw).not.toHaveBeenCalled();
    expect(lib.find).not.toHaveBeenCalled();
  });

  test('a plan without similar_projects gets the plan refusal and no query runs', async () => {
    auth.ng.mockResolvedValue(NextResponse.json({ error: 'PLAN_FEATURE_REQUIRED' }, { status: 403 }));
    const res = await call('?topic=HORIZON-CL5-2026-D4-01');
    expect(res.status).toBe(403);
    expect(db.queryRaw).not.toHaveBeenCalled();
  });
});

describe('/api/cordis/similar-projects input', () => {
  test.each([[''], ['?topic='], ['?topic=%25%25'], ['?topic=AB'], ['?topic=X%00Y-2024'], ['?topic=HORIZON-CL5&limit=zz'], ['?topic=HORIZON-CL5&limit=1e3']])(
    '%s → 400 before any query',
    async (qs) => {
      const res = await call(qs);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ success: false, error: 'invalid_query' });
      expect(db.queryRaw).not.toHaveBeenCalled();
    },
  );

  test('lower case is upper-cased; limit is handed on', async () => {
    await call('?topic=horizon-cl5-2026-d4-01&limit=7');
    expect(lib.find).toHaveBeenCalledWith(TOPIC, { limit: 7 });
  });

  test('unknown topic → 404 topic_not_found', async () => {
    db.queryRaw.mockResolvedValue([]);
    const res = await call('?topic=HORIZON-CL9-2026-ZZ-01');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ success: false, error: 'topic_not_found' });
    expect(lib.find).not.toHaveBeenCalled();
  });
});

describe('/api/cordis/similar-projects empty data is a warning', () => {
  test.each([['no_data'], ['no_match'], ['insufficient']])('status %s → 200 with the status and data as given', async (status) => {
    lib.find.mockResolvedValue({ status, topicIdentifier: TOPIC.identifier, minimum: 5, data: [] });
    const res = await call('?topic=HORIZON-CL5-2026-D4-01');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, status, minimum: 5, data: [], meta: { amountsIn: 'EUR cents', frameworks: ['HORIZON', 'H2020'] } });
  });

  test('a failing query is a fixed 500 code, the Prisma text is not returned', async () => {
    lib.find.mockRejectedValue(new Error('Invalid `prisma.$queryRaw()` invocation: SELECT … FROM "CordisProject"'));
    const res = await call('?topic=HORIZON-CL5-2026-D4-01');
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).not.toContain('CordisProject');
    expect(body).not.toContain('prisma');
  });
});
