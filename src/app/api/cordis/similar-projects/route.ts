import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { internalError } from '@/lib/api-error';
import { prisma } from '@/lib/db';
import { logger } from '@/lib/logger';
import { authenticateCordisRequest } from '@/lib/cordis-api-auth';
import { ngGateResponse } from '@/lib/billing/nexagrant/route-gate';
import {
  findSimilarFundedProjects,
  SIMILAR_PROJECT_FRAMEWORKS,
  type TopicForSimilarity,
} from '@/lib/k2-cordis/similar-projects';

/**
 * GET /api/cordis/similar-projects?topic=<topic identifier>&limit=<5..25>
 *
 * NG-50 (BE-16): funded CORDIS projects similar to one call topic, with
 * consortium and budget (src/lib/k2-cordis/similar-projects.ts). Same doors and
 * plan feature as /api/cordis/projects (`similar_projects`, behind M1).
 *
 * `status` tells the screen what to say: `ok` (≥ 5), `insufficient` (1–4),
 * `no_match` (none for this topic) or `no_data` (no CORDIS grant imported yet).
 * The empty cases are 200 with `data: []`, not an error: the screen shows a
 * warning, it does not fail.
 */
const querySchema = z.object({
  topic: z
    .string()
    .max(80)
    .transform((s) => s.trim().toUpperCase())
    .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9-]{2,79}$/)),
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .optional(),
});

export async function GET(req: NextRequest) {
  const authRes = await authenticateCordisRequest(req, { action: 'view_partner_search', feature: 'similar_projects' });
  if (!authRes.authenticated) return authRes.errorResponse;
  if (authRes.session) {
    const ngRefused = await ngGateResponse(authRes.session, 'view_partner_search', 'similar_projects');
    if (ngRefused) return ngRefused;
  }

  const { searchParams } = new URL(req.url);
  const parsed = querySchema.safeParse({
    topic: searchParams.get('topic') ?? undefined,
    limit: searchParams.get('limit') || undefined,
  });
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'invalid_query' }, { status: 400 });
  }

  try {
    // Topic is shared reference data (no tenantId), as CORDIS is.
    const rows: TopicForSimilarity[] = await prisma.$queryRaw`
      SELECT "identifier", "title", "keywords", "description" FROM "Topic" WHERE "identifier" = ${parsed.data.topic} LIMIT 1
    `;
    const topic = rows[0];
    if (!topic) {
      return NextResponse.json({ success: false, error: 'topic_not_found' }, { status: 404 });
    }

    const result = await findSimilarFundedProjects(topic, { limit: parsed.data.limit });
    return NextResponse.json({
      success: true,
      status: result.status,
      topicIdentifier: result.topicIdentifier,
      minimum: result.minimum,
      // The screen words the attribution from `frameworks` (i18n); `attribution` stays for API clients only.
      meta: {
        license: 'CC BY 4.0',
        attribution: 'Kaynak: CORDIS, Avrupa Komisyonu',
        frameworks: [...SIMILAR_PROJECT_FRAMEWORKS],
        amountsIn: 'EUR cents',
      },
      data: result.data,
    });
  } catch (error) {
    // A Prisma message quotes the query shape and table names: log it, never return it.
    logger.error('[API /api/cordis/similar-projects] query failed', error);
    return internalError({ success: false, error: 'internal_error' });
  }
}
