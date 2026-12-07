import type {
  MatchSignal,
  SimilarProject,
  SimilarProjectMember,
  SimilarProjectsStatus,
} from '@/core/contracts/similar-projects';

/**
 * NG-50 (BE-16) — reads the `/api/cordis/similar-projects` answer defensively.
 *
 * The screen never trusts the body's shape: a row missing its id, title or
 * evidence is dropped (rule 7: a figure is shown only with the CORDIS record it
 * came from), and an unknown `status` makes the whole answer unreadable, which
 * the box shows as an error rather than as "nothing found".
 */

export interface SimilarProjectsView {
  status: SimilarProjectsStatus;
  minimum: number;
  /** The CORDIS programmes the search covered (`meta.frameworks`); empty when the API does not say. */
  frameworks: string[];
  projects: SimilarProject[];
}

const STATUSES: readonly SimilarProjectsStatus[] = ['ok', 'insufficient', 'no_match', 'no_data'];
const SIGNALS: readonly MatchSignal[] = ['same_topic', 'same_topic_other_year', 'same_cluster', 'keyword'];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}
function int(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : null;
}
function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : [];
}

function readMember(v: unknown): SimilarProjectMember | null {
  if (!isRecord(v)) return null;
  const organisationId = str(v.organisationId);
  const name = str(v.name);
  if (!organisationId || !name) return null;
  return {
    organisationId,
    name,
    country: str(v.country),
    activityType: str(v.activityType),
    sme: v.sme === true,
    role: str(v.role) ?? 'participant',
    ecContributionCents: int(v.ecContributionCents),
  };
}

function readProject(v: unknown): SimilarProject | null {
  if (!isRecord(v)) return null;
  const projectId = str(v.projectId);
  const title = str(v.title);
  const evidence = isRecord(v.evidence) ? v.evidence : null;
  // No evidence, or evidence for another record: the row's figures cannot be traced, so it is not shown.
  if (!projectId || !title || !evidence || evidence.source !== 'CORDIS' || evidence.projectId !== projectId) return null;
  const budget = isRecord(v.budget) ? v.budget : {};
  const consortium = isRecord(v.consortium) ? v.consortium : {};
  const similarity = isRecord(v.similarity) ? v.similarity : {};
  const members = Array.isArray(consortium.members)
    ? consortium.members.map(readMember).filter((m): m is SimilarProjectMember => m !== null)
    : [];
  return {
    projectId,
    acronym: str(v.acronym),
    title,
    framework: str(v.framework) ?? '',
    status: str(v.status),
    startDate: str(v.startDate),
    endDate: str(v.endDate),
    topicCodes: strings(v.topicCodes),
    cordisUrl: str(v.cordisUrl) ?? `https://cordis.europa.eu/project/id/${encodeURIComponent(projectId)}`,
    similarity: {
      score: typeof similarity.score === 'number' && Number.isFinite(similarity.score) ? similarity.score : 0,
      matchedBy: strings(similarity.matchedBy).filter((s): s is MatchSignal => (SIGNALS as readonly string[]).includes(s)),
    },
    budget: {
      currency: 'EUR',
      totalCostCents: int(budget.totalCostCents),
      ecMaxContributionCents: int(budget.ecMaxContributionCents),
    },
    consortium: {
      size: int(consortium.size) ?? members.length,
      countries: strings(consortium.countries),
      coordinator: readMember(consortium.coordinator),
      members,
    },
    // NG-16: outputs stay null until BE-16 sends them; an absent field is not an empty list.
    outputs: Array.isArray(v.outputs) ? strings(v.outputs) : null,
    evidence: { source: 'CORDIS', projectId, importedAt: str(evidence.importedAt) ?? '' },
  };
}

/**
 * NG-16 — project duration in whole months, both ends counted (2024-01-01 → 2027-12-31 = 48).
 * Null when either date is missing or unreadable: the card then shows "bilinmiyor", not 0.
 */
export function durationMonths(startDate: string | null, endDate: string | null): number | null {
  if (!startDate || !endDate) return null;
  const start = new Date(startDate);
  const end = new Date(endDate);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  const months =
    (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + (end.getUTCMonth() - start.getUTCMonth()) + 1;
  return months > 0 ? months : null;
}

/** The view of one answer, or null when the body is not a similar-projects answer at all. */
export function readSimilarProjects(body: unknown): SimilarProjectsView | null {
  if (!isRecord(body) || body.success !== true) return null;
  const status = body.status;
  if (typeof status !== 'string' || !(STATUSES as readonly string[]).includes(status)) return null;
  if (!Array.isArray(body.data)) return null;
  const meta = isRecord(body.meta) ? body.meta : {};
  return {
    status: status as SimilarProjectsStatus,
    minimum: int(body.minimum) ?? 5,
    frameworks: strings(meta.frameworks),
    projects: body.data.map(readProject).filter((p): p is SimilarProject => p !== null),
  };
}

/** What the call-detail box shows for one HTTP answer. */
export type SimilarBoxAnswer =
  | { kind: 'ready'; view: SimilarProjectsView }
  | { kind: 'upgrade' }
  | { kind: 'hidden' }
  | { kind: 'error' };

/**
 * NG-495 — maps one `/api/cordis/similar-projects` answer to the box state.
 * - 200 with a readable body → the list (with its warnings).
 * - 404 (`topic_not_found`: a topic the API does not know yet, e.g. just imported) → "data being prepared",
 *   the same view as `no_data`, so the box stays on the page.
 * - 400/401/403 → hidden (module off, no access, refused). 403 NG_FEATURE_NOT_IN_PLAN → upgrade prompt.
 */
export function similarBoxAnswer(status: number, body: unknown): SimilarBoxAnswer {
  const view = status >= 200 && status < 300 ? readSimilarProjects(body) : null;
  if (view) return { kind: 'ready', view };
  if (status >= 200 && status < 300) return { kind: 'error' };
  const code = isRecord(body) ? body.code : undefined;
  if (status === 403 && code === 'NG_FEATURE_NOT_IN_PLAN') return { kind: 'upgrade' };
  if (status === 404) {
    return { kind: 'ready', view: { status: 'no_data', minimum: 5, frameworks: [], projects: [] } };
  }
  if (status === 400 || status === 401 || status === 403) return { kind: 'hidden' };
  return { kind: 'error' };
}

/** Partners shown in the card line, coordinator first; the rest is behind "show consortium". */
export function orderedMembers(project: SimilarProject): SimilarProjectMember[] {
  const coord = project.consortium.coordinator;
  if (!coord) return project.consortium.members;
  return [coord, ...project.consortium.members.filter((m) => m.organisationId !== coord.organisationId)];
}
