/**
 * NG-50 (BE-16) — the answer shape of GET /api/cordis/similar-projects.
 *
 * Producer: src/lib/k2-cordis/similar-projects.ts. Reader: the M1 call-detail
 * box (src/modules/m1/ui/similar-projects). The UI imports only this file, not
 * the producer, so it never reaches the CORDIS tables (rule 2; bindings.test.ts
 * reverse coverage).
 */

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
  /**
   * NG-16 — project outputs (deliverables, results). BE-16 does not send them yet:
   * `undefined` or `null` means "not yet available" (the card shows "veri hazırlanıyor");
   * an empty array means the record has none.
   */
  outputs?: string[] | null;
  evidence: { source: 'CORDIS'; projectId: string; importedAt: string };
}

export interface SimilarProjectsResult {
  status: SimilarProjectsStatus;
  topicIdentifier: string;
  minimum: number;
  data: SimilarProject[];
}
