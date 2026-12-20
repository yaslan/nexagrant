import { evidenceBadge } from './evidence-status';
import { evidenceCategoryOf, type EvidenceCategoryCode } from './evidence-verification';

/** Stable key of a core document; the UI resolves it with `Evidence.ui.coreDocs.<key>`. */
export type CoreDocKey = 'CORPORATE_IDENTITY' | 'SME_DECLARATION' | 'FINANCIAL' | 'ETHICS_GEP';

/**
 * Which recommendation applies. The UI picks the text with `Evidence.ui.recommendation.<code>`,
 * so this module carries no user-facing language (CLAUDE.md §8).
 */
export type HealthRecommendationCode = 'EMPTY' | 'EXPIRED' | 'MISSING_CORE' | 'READY';

export interface HealthScoreResult {
  score: number;
  grade: 'A+' | 'A' | 'B' | 'C' | 'F';
  totalItems: number;
  validCount: number;
  expiringCount: number;
  expiredCount: number;
  missingCoreDocs: CoreDocKey[];
  recommendation: {
    code: HealthRecommendationCode;
    /** Set for EXPIRED: how many expired documents there are. */
    expiredCount: number;
  };
}

export interface MinimalEvidenceItem {
  id: string;
  kind?: string;
  category?: string;
  status?: string;
  validUntil?: Date | string | null;
  title?: string;
  /** Set only when a member verified (or rejected) the document (NG-588). */
  verifiedAt?: Date | string | null;
}

/** An SME declaration is filed under CAT-01 with the trade registry; its title tells them apart. */
const SME_TITLE = /kob[iİı]|\bsme\b/i;

/**
 * The documents every EU application asks for, and which evidence category satisfies each
 * (NG-588). The check used to look for the key text ("CORPORATE_IDENTITY") inside the
 * category, but categories are stored as CAT-01..CAT-08, so no upload ever satisfied it and
 * the list said "missing" forever. Only a verified, unexpired document counts: an unchecked
 * upload is not a document the tenant can rely on (CLAUDE.md §7).
 */
const CORE_DOC_TYPES: ReadonlyArray<{
  key: CoreDocKey;
  matches: (category: EvidenceCategoryCode | null, title: string) => boolean;
}> = [
  {
    key: 'CORPORATE_IDENTITY',
    matches: (c, title) => c === 'CAT-01' && !SME_TITLE.test(title),
  },
  {
    key: 'SME_DECLARATION',
    matches: (c, title) => c === 'CAT-01' && SME_TITLE.test(title),
  },
  {
    key: 'FINANCIAL',
    matches: (c) => c === 'CAT-02',
  },
  {
    key: 'ETHICS_GEP',
    matches: (c) => c === 'CAT-06',
  },
];

/**
 * Calculates the Evidence Pack Health Score (0 - 100)
 */
export function calculateEvidenceHealthScore(items: MinimalEvidenceItem[]): HealthScoreResult {
  const totalItems = items.length;

  if (totalItems === 0) {
    return {
      score: 0,
      grade: 'F',
      totalItems: 0,
      validCount: 0,
      expiringCount: 0,
      expiredCount: 0,
      missingCoreDocs: CORE_DOC_TYPES.map(c => c.key),
      recommendation: { code: 'EMPTY', expiredCount: 0 },
    };
  }

  const now = new Date();

  let validCount = 0;
  let expiringCount = 0;
  let expiredCount = 0;

  // One rule for the badge and for this score, so the header cannot say "1 valid
  // document" about a row the list badges as unverified.
  items.forEach(item => {
    const badge = evidenceBadge(item, now);

    if (badge.kind === 'EXPIRED') {
      expiredCount++;
    } else if (badge.kind === 'EXPIRING_SOON') {
      expiringCount++;
      validCount++;
    } else if (badge.kind === 'VALID') {
      validCount++;
    }
    // UNVERIFIED and REJECTED count towards nothing. A document nobody has checked is
    // not readiness, and reporting it as such is what CLAUDE.md §7 forbids.
  });

  // Core documents: only a verified, unexpired document of the right category counts.
  // "Verified" means a member is on record as having decided (verifiedAt): a VALID status
  // left by the old column default, which nobody chose, does not satisfy a core document
  // (NG-588 B-1, CLAUDE.md §7).
  const usable = items.filter((item) => {
    const kind = evidenceBadge(item, now).kind;
    return (kind === 'VALID' || kind === 'EXPIRING_SOON') && item.verifiedAt != null;
  });
  const missingCoreDocs: CoreDocKey[] = [];
  CORE_DOC_TYPES.forEach((core) => {
    const hasDoc = usable.some((i) => core.matches(evidenceCategoryOf(i), i.title ?? ''));
    if (!hasDoc) {
      missingCoreDocs.push(core.key);
    }
  });

  const coreDocsScore = Math.max(0, 40 - missingCoreDocs.length * 10); // Max 40 points
  const validityRatio = totalItems > 0 ? (validCount / totalItems) : 0;
  const validityScore = Math.round(validityRatio * 60); // Max 60 points
  const expiredPenalty = expiredCount * 15; // 15 pts penalty per expired doc

  const rawScore = coreDocsScore + validityScore - expiredPenalty;
  const score = Math.max(0, Math.min(100, rawScore));

  let grade: 'A+' | 'A' | 'B' | 'C' | 'F' = 'F';
  if (score >= 90) grade = 'A+';
  else if (score >= 80) grade = 'A';
  else if (score >= 65) grade = 'B';
  else if (score >= 50) grade = 'C';

  let recommendation: HealthScoreResult['recommendation'] = { code: 'READY', expiredCount: 0 };

  if (expiredCount > 0) {
    recommendation = { code: 'EXPIRED', expiredCount };
  } else if (missingCoreDocs.length > 0) {
    recommendation = { code: 'MISSING_CORE', expiredCount: 0 };
  }

  return {
    score,
    grade,
    totalItems,
    validCount,
    expiringCount,
    expiredCount,
    missingCoreDocs,
    recommendation,
  };
}
