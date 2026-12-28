/**
 * NG-628 Faz B — the M0 (Call Fit) rule score for one tenant over the open calls, as pure functions.
 *
 * No database, no auth, no AI here. The route (src/app/api/m0/open-calls/route.ts) and the data
 * loader (./call-fit-data.ts) call these. Nothing is written: the score is computed per request and
 * is never stored in TopicMatch (that row belongs to G0) or anywhere else.
 */
import { type CriterionResult, foldTerm, type RuleProfile } from '@/lib/scoring/call-rule-score';
import {
  compareRuleScoresV2,
  type RuleCallV2,
  type RuleScoreV2,
  scoreCallForProfileV2,
} from '@/lib/scoring/call-rule-score-v2';
import { TR_EN_TERMS } from '@/lib/scoring/tr-en-terms';

export const CALL_FIT_TIMEZONE = 'Europe/Brussels';
export const CALL_FIT_DEFAULT_PAGE_SIZE = 20;
export const CALL_FIT_MAX_PAGE_SIZE = 50;

/**
 * NG-634: the only threshold for a recommendation. A call is recommended when it is not blocked
 * (country, applicant type), a profile keyword hits it, and its score (0..100, known-weight scale) is
 * at least this value. An unknown call TRL does not stop it (owner decision, 28.12.2026): SEDIA sends no
 * TRL at all, so requiring one left every list empty. The item keeps status `call_trl_unknown` and
 * `missingInfo: ['call.trl', ...]`; a screen that shows the recommendation must show that too.
 */
export const CALL_FIT_RECOMMEND_MIN_SCORE = 50;

/** Profile-level status codes (the route answers 409 with one of these). */
export type ProfileStatus = 'profile_empty' | 'profile_incomplete';
export type ProfileMissing = 'country' | 'trlRange';

export type ProfileGate =
  | { ok: true; profile: RuleProfile }
  | { ok: false; status: 'profile_empty' }
  | { ok: false; status: 'profile_incomplete'; missing: ProfileMissing[] };

export interface TenantProfileInput {
  country: string | null;
  orgType: string | null;
  keywords: readonly string[];
  /** `TenantProfile.trlRange`. An empty array is "not declared", never a default TRL. */
  trlRange: readonly number[];
}

/**
 * Decides whether the tenant may be scored at all. A missing TenantProfile row, or one without any
 * keyword, is `profile_empty`. A declared keyword list without country or without a TRL range is
 * `profile_incomplete`. A TRL range of [] is not declared: it is never scored as the user's answer.
 */
export function profileGate(input: TenantProfileInput | null): ProfileGate {
  const keywords = (input?.keywords ?? []).map((k) => k.trim()).filter(Boolean);
  if (!input || keywords.length === 0) return { ok: false, status: 'profile_empty' };
  const missing: ProfileMissing[] = [];
  if (!input.country || input.country.trim() === '') missing.push('country');
  const [min, max] = input.trlRange;
  const trlDeclared =
    input.trlRange.length === 2 && Number.isInteger(min) && Number.isInteger(max) && (min ?? 0) <= (max ?? 0);
  if (!trlDeclared) missing.push('trlRange');
  if (missing.length > 0) return { ok: false, status: 'profile_incomplete', missing };
  return {
    ok: true,
    profile: {
      country: input.country,
      orgType: input.orgType,
      trlRange: [min as number, max as number],
      keywords,
    },
  };
}

/**
 * Profile keywords with no entry in the TR→EN glossary, one by one. The UI asks the tenant for an
 * English term for each; the score does not change for them (they are matched as typed).
 */
export function unknownKeywords(keywords: readonly string[]): string[] {
  const known = new Set(Object.keys(TR_EN_TERMS).map(foldTerm));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const keyword of keywords) {
    const trimmed = keyword.trim();
    const folded = foldTerm(trimmed);
    if (!folded || known.has(folded) || seen.has(folded)) continue;
    seen.add(folded);
    out.push(trimmed);
  }
  return out;
}

/**
 * What is known about the call. One status per call, in this priority order. The first two block a
 * recommendation; `call_trl_unknown` does not (NG-634), it tells the reader the TRL was not compared.
 */
export type CallFitStatus =
  | 'country_not_eligible'
  | 'applicant_type_not_eligible'
  | 'call_trl_unknown'
  | 'scored';

export interface CallFitItem {
  identifier: string;
  title: string;
  status: CallFitStatus;
  /** Score 0..100 on the known-weight scale, or null when no criterion could be scored. */
  score: number | null;
  /** True only when the call is not blocked, has a profile keyword hit and its score is at least CALL_FIT_RECOMMEND_MIN_SCORE. */
  recommended: boolean;
  deadline: string | null;
  deadlineTz: string;
  criteria: Array<{ criterion: string; state: CriterionResult['state']; points: number; max: number; code: string }>;
  /** Criteria that counted toward the score. */
  countedCriteria: string[];
  /** Criteria that could not be scored (missing on the profile or the call). Shown apart from counted ones. */
  unknownCriteria: string[];
  /** Codes for the missing information behind the unknown criteria, e.g. `call.trl`. */
  missingInfo: string[];
  titleHits: string[];
  bodyHits: string[];
}

const STATUS_OF_BLOCK: Record<string, CallFitStatus> = {
  ULKE_UYGUN_DEGIL: 'country_not_eligible',
  KURUM_TURU_UYGUN_DEGIL: 'applicant_type_not_eligible',
};

const MISSING_OF_CODE: Record<string, string> = {
  PROFIL_TRL_YOK: 'profile.trlRange',
  TRL_BILINMIYOR: 'call.trl',
};

function statusOf(score: RuleScoreV2): CallFitStatus {
  for (const reason of score.blockReasons) {
    const status = STATUS_OF_BLOCK[reason];
    if (status) return status;
  }
  if (score.criteria.some((c) => c.code === 'TRL_BILINMIYOR')) return 'call_trl_unknown';
  return 'scored';
}

/**
 * Scores every call for the profile and returns the list in display order: recommendations first
 * (not blocked, topic hit, score >= CALL_FIT_RECOMMEND_MIN_SCORE), then everything else in the same ranking.
 * A call below the threshold is never placed among the recommendations.
 */
export function scoreOpenCalls(
  profile: RuleProfile,
  calls: readonly RuleCallV2[],
  now: string,
): { items: CallFitItem[]; recommendedCount: number } {
  const scored = calls.map((call) => {
    const raw = scoreCallForProfileV2(profile, call, now, { glossary: TR_EN_TERMS });
    const status = statusOf(raw);
    // A call with no keyword hit is not a recommendation, even when country and TRL fit: the topic is
    // what the tenant asked for. The score itself is unchanged; this only decides the badge and order.
    const topicHit = raw.titleHits.length + raw.bodyHits.length > 0;
    const blocked = status === 'country_not_eligible' || status === 'applicant_type_not_eligible';
    const recommended = !blocked && topicHit && (raw.score ?? 0) >= CALL_FIT_RECOMMEND_MIN_SCORE;
    const unknown = raw.criteria.filter((c) => c.state === 'unknown');
    const item: CallFitItem = {
      identifier: call.identifier,
      title: call.title,
      status,
      score: raw.score,
      recommended,
      deadline: raw.nearestUpcoming,
      deadlineTz: CALL_FIT_TIMEZONE,
      criteria: raw.criteria.map((c) => ({
        criterion: c.criterion,
        state: c.state,
        points: c.points,
        max: c.max,
        code: c.code,
      })),
      countedCriteria: raw.criteria.filter((c) => c.state === 'scored').map((c) => c.criterion),
      unknownCriteria: unknown.map((c) => c.criterion),
      missingInfo: unknown.map((c) => MISSING_OF_CODE[c.code] ?? c.code),
      titleHits: raw.titleHits,
      bodyHits: raw.bodyHits,
    };
    return { item, raw };
  });

  scored.sort((a, b) => {
    const rec = Number(b.item.recommended) - Number(a.item.recommended);
    if (rec !== 0) return rec;
    return compareRuleScoresV2(a.raw, b.raw) || a.item.identifier.localeCompare(b.item.identifier);
  });

  return {
    items: scored.map((s) => s.item),
    recommendedCount: scored.filter((s) => s.item.recommended).length,
  };
}

export interface PageResult<T> {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  items: T[];
}

/** 1-based page of an already ordered list. Out-of-range pages are empty, not an error. */
export function pageOf<T>(all: readonly T[], page: number, pageSize: number): PageResult<T> {
  const total = all.length;
  const start = (page - 1) * pageSize;
  return {
    page,
    pageSize,
    total,
    totalPages: Math.ceil(total / pageSize),
    items: all.slice(start, start + pageSize),
  };
}

export type PagingParse =
  | { ok: true; page: number; pageSize: number }
  | { ok: false; field: 'page' | 'pageSize' };

/** Plain positive integers only: "2", not " 2", "2.0", "1e1" or "0x2". */
export function parsePaging(rawPage: string | null, rawPageSize: string | null): PagingParse {
  const intOf = (raw: string | null, fallback: number, max: number) => {
    if (raw === null) return fallback;
    if (!/^[1-9]\d{0,3}$/.test(raw)) return null;
    const n = Number(raw);
    return n <= max ? n : null;
  };
  const page = intOf(rawPage, 1, 100_000);
  if (page === null) return { ok: false, field: 'page' };
  const pageSize = intOf(rawPageSize, CALL_FIT_DEFAULT_PAGE_SIZE, CALL_FIT_MAX_PAGE_SIZE);
  if (pageSize === null) return { ok: false, field: 'pageSize' };
  return { ok: true, page, pageSize };
}
