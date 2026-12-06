import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/**
 * NG-50 (BE-16) — funded CORDIS projects similar to one call topic, each with
 * its consortium and budget.
 *
 * No new table and no embedding: CordisProject carries no vector (NG-35 is the
 * vector path), so similarity is read from what is already imported.
 *   1. same topic code                        (CordisProjectTopic.topicCode = identifier)
 *   2. same topic in another year             (HORIZON-CL5-2026-D4-01 ~ HORIZON-CL5-____-D4-01%)
 *   3. same cluster                           (HORIZON-CL5-%) — a boost only, never enough alone
 *   4. keyword overlap with the topic text    (Postgres full text over title + objective)
 * A project is a candidate when 1, 2 or 4 holds. The score is a weighted sum;
 * `matchedBy` says which signals fired, so every row explains why it is listed.
 *
 * "Funded" = a CORDIS grant (framework HORIZON or H2020) that is not TERMINATED
 * and has a positive EC contribution. Rows keep.eu writes into the same table
 * (framework INTERREG) are left out: the card limits the source to CORDIS.
 *
 * Money: CORDIS stores whole EUR (`parseBigIntEur`). The response turns every
 * amount into integer cents (minor unit, CLAUDE.md rule 9); whole EUR × 100 is
 * exact. Every figure carries the CORDIS project id it was read from.
 *
 * Full text reads "CordisProject"."searchVector", a stored tsvector of title +
 * objective with a GIN index (prisma/migrations/add-cordis-project-search-vector.sql);
 * recomputing it per row took ~9 s on 24,705 projects.
 */

/** Below this many results the response says `insufficient` instead of `ok` (card: at least 5). */
export const SIMILAR_PROJECTS_MIN = 5;
export const SIMILAR_PROJECTS_DEFAULT_LIMIT = 10;
export const SIMILAR_PROJECTS_MAX_LIMIT = 25;
/** Participants listed per project at most; `consortium.size` still counts all of them. */
export const SIMILAR_PROJECTS_MAX_MEMBERS = 100;
/** Search terms taken from the topic text at most. */
export const SIMILAR_PROJECTS_MAX_TERMS = 24;

export const SIMILAR_PROJECT_FRAMEWORKS = ['HORIZON', 'H2020'] as const;

const WEIGHT = { sameTopic: 4, sameTopicOtherYear: 2, sameCluster: 1, keyword: 1 } as const;

/** Words that carry no topic meaning in call texts; Postgres drops English stop words itself. */
const NOISE = new Set([
  'and', 'the', 'for', 'with', 'from', 'into', 'that', 'this', 'their', 'will', 'are', 'can',
  'call', 'calls', 'topic', 'topics', 'project', 'projects', 'proposal', 'proposals', 'action',
  'actions', 'support', 'programme', 'program', 'expected', 'outcome', 'outcomes', 'scope',
  'horizon', 'europe', 'european', 'new', 'should', 'also', 'other',
]);

export type MatchSignal = 'same_topic' | 'same_topic_other_year' | 'same_cluster' | 'keyword';

/** `ok` ≥ SIMILAR_PROJECTS_MIN; `insufficient` 1..MIN-1; `no_match` none for this topic; `no_data` no CORDIS grant imported at all. */
export type SimilarProjectsStatus = 'ok' | 'insufficient' | 'no_match' | 'no_data';

export interface TopicForSimilarity {
  identifier: string;
  title: string;
  keywords: string[];
  description: string | null;
}

export interface SimilarProjectMember {
  organisationId: string;
  name: string;
  country: string | null;
  activityType: string | null;
  sme: boolean;
  role: string;
  /** EC contribution to this member, integer EUR cents; null when CORDIS has none. */
  ecContributionCents: number | null;
}

export interface SimilarProject {
  projectId: string;
  acronym: string | null;
  title: string;
  framework: string;
  status: string | null;
  startDate: string | null;
  endDate: string | null;
  topicCodes: string[];
  cordisUrl: string;
  similarity: { score: number; matchedBy: MatchSignal[] };
  budget: {
    currency: 'EUR';
    totalCostCents: number | null;
    ecMaxContributionCents: number | null;
  };
  consortium: {
    size: number;
    countries: string[];
    coordinator: SimilarProjectMember | null;
    members: SimilarProjectMember[];
  };
  evidence: { source: 'CORDIS'; projectId: string; importedAt: string };
}

export interface SimilarProjectsResult {
  status: SimilarProjectsStatus;
  topicIdentifier: string;
  minimum: number;
  data: SimilarProject[];
}

// ───────────────────────── pure helpers (unit tested) ─────────────────────────

/** Topic identifier split around its first year segment (19xx/20xx), or null without one. */
function yearSplit(identifier: string): { before: string[]; after: string[] } | null {
  const parts = identifier.split('-');
  const at = parts.findIndex((p) => /^(19|20)\d{2}$/.test(p));
  if (at <= 0) return null;
  return { before: parts.slice(0, at), after: parts.slice(at + 1) };
}

/**
 * LIKE pattern for the same topic in any year: `HORIZON-CL5-2026-D4-01` →
 * `HORIZON-CL5-____-D4-01%`. Null when the identifier has no year or nothing
 * after it. The identifier is validated to `[A-Z0-9-]`, so it holds no `%`/`_`.
 */
export function topicFamilyPattern(identifier: string): string | null {
  const split = yearSplit(identifier);
  if (!split || split.after.length === 0) return null;
  return `${split.before.join('-')}-____-${split.after.join('-')}%`;
}

/**
 * LIKE pattern for the cluster: `HORIZON-CL5-2026-D4-01` → `HORIZON-CL5-%`.
 * Needs two segments before the year, so `EUROSTARS-2026-01-01` gets none
 * (a bare programme name would match the whole programme).
 */
export function topicClusterPattern(identifier: string): string | null {
  const split = yearSplit(identifier);
  if (!split || split.before.length < 2) return null;
  return `${split.before.join('-')}-%`;
}

/**
 * Search terms from the topic text: lower-cased letter/digit words of three or
 * more characters, noise words out, first SIMILAR_PROJECTS_MAX_TERMS distinct
 * ones kept (title and keywords first, then the description). Only letters and
 * digits survive, so the `|`-joined result cannot carry tsquery syntax.
 */
export function topicSearchTerms(topic: TopicForSimilarity): string[] {
  const text = [topic.title, ...topic.keywords, topic.description ?? ''].join(' ');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 3 || /^\d+$/.test(raw) || NOISE.has(raw) || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
    if (out.length >= SIMILAR_PROJECTS_MAX_TERMS) break;
  }
  return out;
}

/** Whole EUR (CORDIS) → integer cents, or null when absent or past the safe-integer range. */
export function eurToCents(whole: bigint | string | null | undefined): number | null {
  if (whole === null || whole === undefined) return null;
  const cents = BigInt(whole) * BigInt(100);
  const n = Number(cents);
  return Number.isSafeInteger(n) ? n : null;
}

export function classifySimilarResult(found: number, cordisGrants: number): SimilarProjectsStatus {
  if (cordisGrants === 0) return 'no_data';
  if (found === 0) return 'no_match';
  return found >= SIMILAR_PROJECTS_MIN ? 'ok' : 'insufficient';
}

export function clampSimilarLimit(limit: number | undefined): number {
  const n = limit ?? SIMILAR_PROJECTS_DEFAULT_LIMIT;
  return Math.min(SIMILAR_PROJECTS_MAX_LIMIT, Math.max(SIMILAR_PROJECTS_MIN, n));
}

// ───────────────────────── queries ─────────────────────────

interface RankedRow {
  id: string;
  acronym: string | null;
  title: string;
  framework: string;
  status: string | null;
  startDate: Date | null;
  endDate: Date | null;
  totalCost: string | null;
  ecMaxContribution: string | null;
  importedAt: Date;
  sameTopic: boolean;
  sameFamily: boolean;
  sameCluster: boolean;
  keywordRank: number;
  score: number;
  topicCodes: string[];
}

interface MemberRow {
  projectId: string;
  organisationId: string;
  name: string;
  country: string | null;
  activityType: string | null;
  sme: boolean;
  role: string;
  ecContribution: string | null;
}

const FRAMEWORKS = Prisma.join(SIMILAR_PROJECT_FRAMEWORKS.map((f) => Prisma.sql`${f}`));

/** CORDIS grants that count as funded; `no_data` when this is 0. */
async function countFundedGrants(db: typeof prisma): Promise<number> {
  const rows: Array<{ n: number }> = await db.$queryRaw`
    SELECT COUNT(*)::int AS n FROM "CordisProject"
    WHERE "framework" IN (${FRAMEWORKS})
      AND COALESCE(UPPER("status"), '') <> 'TERMINATED'
      AND "ecMaxContribution" > 0
  `;
  return rows[0]?.n ?? 0;
}

export async function findSimilarFundedProjects(
  topic: TopicForSimilarity,
  options: { limit?: number } = {},
  db: typeof prisma = prisma,
): Promise<SimilarProjectsResult> {
  const limit = clampSimilarLimit(options.limit);
  const family = topicFamilyPattern(topic.identifier);
  const cluster = topicClusterPattern(topic.identifier);
  const terms = topicSearchTerms(topic);
  // Empty string → to_tsquery returns an empty query that matches nothing (a NOTICE, not an error).
  const tsquery = terms.join(' | ');

  const ranked: RankedRow[] = await db.$queryRaw`
    WITH q AS (SELECT to_tsquery('english', ${tsquery}) AS query),
    signals AS (
      SELECT
        p."id",
        EXISTS (SELECT 1 FROM "CordisProjectTopic" t WHERE t."projectId" = p."id" AND t."topicCode" = ${topic.identifier}) AS "sameTopic",
        (${family}::text IS NOT NULL AND EXISTS (
          SELECT 1 FROM "CordisProjectTopic" t WHERE t."projectId" = p."id" AND t."topicCode" LIKE ${family}
        )) AS "sameFamily",
        (${cluster}::text IS NOT NULL AND EXISTS (
          SELECT 1 FROM "CordisProjectTopic" t WHERE t."projectId" = p."id" AND t."topicCode" LIKE ${cluster}
        )) AS "sameCluster",
        CASE
          WHEN p."searchVector" @@ q.query
          THEN ts_rank_cd(p."searchVector", q.query, 32)
          ELSE 0
        END::float8 AS "keywordRank"
      FROM "CordisProject" p, q
      WHERE p."framework" IN (${FRAMEWORKS})
        AND COALESCE(UPPER(p."status"), '') <> 'TERMINATED'
        AND p."ecMaxContribution" > 0
        AND (
          p."searchVector" @@ q.query
          OR EXISTS (
            SELECT 1 FROM "CordisProjectTopic" t
            WHERE t."projectId" = p."id"
              AND (t."topicCode" = ${topic.identifier} OR (${family}::text IS NOT NULL AND t."topicCode" LIKE ${family}))
          )
        )
    )
    SELECT
      p."id", p."acronym", p."title", p."framework", p."status", p."startDate", p."endDate",
      p."totalCost"::text AS "totalCost", p."ecMaxContribution"::text AS "ecMaxContribution", p."importedAt",
      s."sameTopic", s."sameFamily", s."sameCluster", s."keywordRank",
      (${WEIGHT.sameTopic} * s."sameTopic"::int
        + ${WEIGHT.sameTopicOtherYear} * s."sameFamily"::int
        + ${WEIGHT.sameCluster} * s."sameCluster"::int
        + ${WEIGHT.keyword} * s."keywordRank")::float8 AS "score",
      COALESCE((SELECT array_agg(t."topicCode" ORDER BY t."topicCode") FROM "CordisProjectTopic" t WHERE t."projectId" = p."id"), '{}') AS "topicCodes"
    FROM signals s
    JOIN "CordisProject" p ON p."id" = s."id"
    ORDER BY "score" DESC, p."ecMaxContribution" DESC, p."id" ASC
    LIMIT ${limit}
  `;

  if (ranked.length === 0) {
    const grants = await countFundedGrants(db);
    return { status: classifySimilarResult(0, grants), topicIdentifier: topic.identifier, minimum: SIMILAR_PROJECTS_MIN, data: [] };
  }

  const ids = ranked.map((r) => r.id);
  const members: MemberRow[] = await db.$queryRaw`
    SELECT pa."projectId", pa."organisationId", o."name", o."country", o."activityType", o."sme", pa."role",
           pa."ecContribution"::text AS "ecContribution"
    FROM "CordisParticipation" pa
    JOIN "CordisOrganization" o ON o."organisationId" = pa."organisationId"
    WHERE pa."projectId" IN (${Prisma.join(ids)})
    ORDER BY pa."projectId", (pa."role" = 'coordinator') DESC, pa."order" ASC NULLS LAST, pa."organisationId" ASC
  `;
  const byProject = new Map<string, MemberRow[]>();
  for (const m of members) {
    const list = byProject.get(m.projectId) ?? [];
    list.push(m);
    byProject.set(m.projectId, list);
  }

  const data = ranked.map((row) => toSimilarProject(row, byProject.get(row.id) ?? []));
  return {
    status: classifySimilarResult(data.length, data.length),
    topicIdentifier: topic.identifier,
    minimum: SIMILAR_PROJECTS_MIN,
    data,
  };
}

function toMember(m: MemberRow): SimilarProjectMember {
  return {
    organisationId: m.organisationId,
    name: m.name,
    country: m.country,
    activityType: m.activityType,
    sme: m.sme,
    role: m.role,
    ecContributionCents: eurToCents(m.ecContribution),
  };
}

export function toSimilarProject(row: RankedRow, memberRows: MemberRow[]): SimilarProject {
  const matchedBy: MatchSignal[] = [];
  if (row.sameTopic) matchedBy.push('same_topic');
  if (row.sameFamily && !row.sameTopic) matchedBy.push('same_topic_other_year');
  if (row.sameCluster) matchedBy.push('same_cluster');
  if (row.keywordRank > 0) matchedBy.push('keyword');

  const coordinatorRow = memberRows.find((m) => m.role === 'coordinator');
  const countries = [...new Set(memberRows.map((m) => m.country).filter((c): c is string => Boolean(c)))].sort();

  return {
    projectId: row.id,
    acronym: row.acronym,
    title: row.title,
    framework: row.framework,
    status: row.status,
    startDate: row.startDate ? row.startDate.toISOString() : null,
    endDate: row.endDate ? row.endDate.toISOString() : null,
    topicCodes: row.topicCodes,
    cordisUrl: `https://cordis.europa.eu/project/id/${encodeURIComponent(row.id)}`,
    similarity: { score: Math.round(row.score * 1000) / 1000, matchedBy },
    budget: {
      currency: 'EUR',
      totalCostCents: eurToCents(row.totalCost),
      ecMaxContributionCents: eurToCents(row.ecMaxContribution),
    },
    consortium: {
      size: memberRows.length,
      countries,
      coordinator: coordinatorRow ? toMember(coordinatorRow) : null,
      members: memberRows.slice(0, SIMILAR_PROJECTS_MAX_MEMBERS).map(toMember),
    },
    evidence: { source: 'CORDIS', projectId: row.id, importedAt: row.importedAt.toISOString() },
  };
}
