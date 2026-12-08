import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { prisma } from '@/lib/db';
import { findSimilarFundedProjects, type TopicForSimilarity } from '@/lib/k2-cordis/similar-projects';
import { skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-50 (BE-16) — similar funded CORDIS projects against real Postgres. A mock
 * cannot show the LIKE year wildcard, the full-text match through the trigger-
 * filled "searchVector" (add-cordis-project-search-vector.sql), the funded filter
 * or the ordering; this does.
 *
 * `.live`: needs DATABASE_URL; skips locally without it, fails in CI.
 * Fixture ids start with `NG50LIVE-` / `NG50-ORG-`; removed before and after.
 * The topic words ("zorblax", "quindle") occur in no real CORDIS text, so real
 * rows in a shared database cannot enter the result.
 *
 * Topic NG50LIVE-CL9-2026-D1-01 "Zorblax quindle":
 *   P1  same code                              ec 100 → 4 + 2 (family) + 1 (cluster) = 7
 *   P2  NG50LIVE-CL9-2024-D1-01-03  (family)    ec 300 → 3
 *   P3  NG50LIVE-CL9-2023-D1-01     (family)    ec 200 → 3, after P2 (lower EC)
 *   P5  NG50LIVE-CL9-2022-D7-02 (cluster) + "quindle" in objective → 1 + rank
 *   P4  no code match, "zorblax" in title       → rank
 *   P6  cluster only, no keyword                → not a candidate
 *   P7  same code but TERMINATED                → not funded
 *   P8  same code but framework INTERREG        → not CORDIS
 *   P9  same code but no EC contribution        → not funded
 */

const TOPIC: TopicForSimilarity = {
  identifier: 'NG50LIVE-CL9-2026-D1-01',
  title: 'Zorblax quindle',
  keywords: [],
  description: null,
};
const ORG = { TR: 'NG50-ORG-TR', DE: 'NG50-ORG-DE', FR: 'NG50-ORG-FR' } as const;

const enabled = Boolean(process.env.DATABASE_URL);

async function cleanup() {
  await prisma.cordisProject.deleteMany({ where: { id: { startsWith: 'NG50LIVE-' } } });
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: { startsWith: 'NG50-ORG-' } } });
}

describe.skipIf(!enabled)('findSimilarFundedProjects (live DB)', () => {
  beforeAll(async () => {
    if (!enabled) {
      skipOrFailInCi('cordis-similar-projects.live', 'DATABASE_URL is not set');
      return;
    }
    await cleanup();
    await prisma.cordisOrganization.createMany({
      data: [
        { organisationId: ORG.TR, name: 'NG50 TR ORG', country: 'TR', activityType: 'PRC', sme: true, isTurkish: true },
        { organisationId: ORG.DE, name: 'NG50 DE ORG', country: 'DE', activityType: 'HES' },
        { organisationId: ORG.FR, name: 'NG50 FR ORG', country: 'FR', activityType: 'REC' },
      ],
    });
    const project = (id: string, extra: Record<string, unknown> = {}) => ({
      id: `NG50LIVE-${id}`,
      title: `Fixture ${id}`,
      objective: 'Plain fixture text.',
      framework: 'HORIZON',
      status: 'SIGNED',
      ecMaxContribution: BigInt(100),
      totalCost: BigInt(150),
      ...extra,
    });
    await prisma.cordisProject.createMany({
      data: [
        project('P1', { acronym: 'P1', totalCost: BigInt(4999750), ecMaxContribution: BigInt(100) }),
        project('P2', { ecMaxContribution: BigInt(300) }),
        project('P3', { ecMaxContribution: BigInt(200) }),
        project('P4', { title: 'Zorblax platform' }),
        project('P5', { objective: 'A quindle demonstrator.' }),
        project('P6'),
        project('P7', { status: 'TERMINATED' }),
        project('P8', { framework: 'INTERREG' }),
        project('P9', { ecMaxContribution: null }),
      ],
    });
    await prisma.cordisProjectTopic.createMany({
      data: [
        { projectId: 'NG50LIVE-P1', topicCode: TOPIC.identifier },
        { projectId: 'NG50LIVE-P2', topicCode: 'NG50LIVE-CL9-2024-D1-01-03' },
        { projectId: 'NG50LIVE-P3', topicCode: 'NG50LIVE-CL9-2023-D1-01' },
        { projectId: 'NG50LIVE-P5', topicCode: 'NG50LIVE-CL9-2022-D7-02' },
        { projectId: 'NG50LIVE-P6', topicCode: 'NG50LIVE-CL9-2022-D7-03' },
        { projectId: 'NG50LIVE-P7', topicCode: TOPIC.identifier },
        { projectId: 'NG50LIVE-P8', topicCode: TOPIC.identifier },
        { projectId: 'NG50LIVE-P9', topicCode: TOPIC.identifier },
      ],
    });
    await prisma.cordisParticipation.createMany({
      data: [
        { projectId: 'NG50LIVE-P1', organisationId: ORG.DE, role: 'participant', order: 2, ecContribution: BigInt(30) },
        { projectId: 'NG50LIVE-P1', organisationId: ORG.TR, role: 'coordinator', order: 1, ecContribution: BigInt(60) },
        { projectId: 'NG50LIVE-P1', organisationId: ORG.FR, role: 'participant', order: 3, ecContribution: null },
        { projectId: 'NG50LIVE-P2', organisationId: ORG.DE, role: 'coordinator', order: 1, ecContribution: BigInt(300) },
      ],
    });
  });

  afterAll(async () => {
    if (enabled) await cleanup();
  });

  test('at least 5 funded projects, in signal order; unfunded, terminated, INTERREG and cluster-only rows left out', async () => {
    const result = await findSimilarFundedProjects(TOPIC, { limit: 25 });
    expect(result.status).toBe('ok');
    expect(result.minimum).toBe(5);
    expect(result.data.map((p) => p.projectId)).toEqual(['NG50LIVE-P1', 'NG50LIVE-P2', 'NG50LIVE-P3', 'NG50LIVE-P5', 'NG50LIVE-P4']);
    expect(result.data.map((p) => p.similarity.matchedBy)).toEqual([
      ['same_topic', 'same_cluster'],
      ['same_topic_other_year', 'same_cluster'],
      ['same_topic_other_year', 'same_cluster'],
      ['same_cluster', 'keyword'],
      ['keyword'],
    ]);
  });

  test('consortium and budget come back from the CORDIS rows, amounts in cents', async () => {
    const result = await findSimilarFundedProjects(TOPIC, { limit: 25 });
    const p1 = result.data[0]!;
    expect(p1.budget).toEqual({ currency: 'EUR', totalCostCents: 499975000, ecMaxContributionCents: 10000 });
    expect(p1.consortium.size).toBe(3);
    expect(p1.consortium.countries).toEqual(['DE', 'FR', 'TR']);
    expect(p1.consortium.coordinator).toEqual({
      organisationId: ORG.TR,
      name: 'NG50 TR ORG',
      country: 'TR',
      activityType: 'PRC',
      sme: true,
      role: 'coordinator',
      ecContributionCents: 6000,
    });
    expect(p1.consortium.members.map((m) => [m.organisationId, m.ecContributionCents])).toEqual([
      [ORG.TR, 6000],
      [ORG.DE, 3000],
      [ORG.FR, null],
    ]);
    expect(p1.topicCodes).toEqual([TOPIC.identifier]);
    expect(p1.evidence).toMatchObject({ source: 'CORDIS', projectId: 'NG50LIVE-P1' });
    // A project with no participation row is still listed, with an empty consortium.
    const p4 = result.data.find((p) => p.projectId === 'NG50LIVE-P4')!;
    expect(p4.consortium).toEqual({ size: 0, countries: [], coordinator: null, members: [] });
  });

  test('the trigger keeps searchVector current when the objective changes', async () => {
    await prisma.cordisProject.update({ where: { id: 'NG50LIVE-P6' }, data: { objective: 'Now about zorblax.' } });
    const result = await findSimilarFundedProjects(TOPIC, { limit: 25 });
    expect(result.data.map((p) => p.projectId)).toContain('NG50LIVE-P6');
    await prisma.cordisProject.update({ where: { id: 'NG50LIVE-P6' }, data: { objective: 'Plain fixture text.' } });
  });

  test('a topic nothing matches → no_match with no rows (CORDIS has grants)', async () => {
    const result = await findSimilarFundedProjects({
      identifier: 'NG50LIVE-QQ-2026-01',
      title: 'Blorptastic snarfwidget',
      keywords: [],
      description: null,
    });
    expect(result).toEqual({ status: 'no_match', topicIdentifier: 'NG50LIVE-QQ-2026-01', minimum: 5, data: [] });
  });
});
