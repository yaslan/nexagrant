/**
 * NG-628 Faz B — the M0 (Call Fit) rule score for one tenant over the open calls, as pure functions.
 *
 * No database, no auth, no AI here. The route (src/app/api/m0/open-calls/route.ts) and the data
 * loader (./call-fit-data.ts) call these. Nothing is written: the score is computed per request and
 * is never stored in TopicMatch (that row belongs to G0) or anywhere else.
 */
import {
  CONFIDENT_WEIGHT,
  type CriterionResult,
  foldTerm,
  RULE_WEIGHTS,
  type RuleProfile,
  type UnknownCriterionCode,
  type UnknownCriterionResult,
} from '@/lib/scoring/call-rule-score';
import {
  compareRuleScoresV2,
  type RuleCallV2,
  type RuleScoreV2,
  scoreCallForProfileV2,
} from '@/lib/scoring/call-rule-score-v2';
import { isCountryEligible } from '@/lib/scoring/g0-features';
import { TR_EN_TERMS } from '@/lib/scoring/tr-en-terms';
import { enqueue, yieldTurn } from '@/modules/m0/server/scoring-queue';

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
  /** The missing information behind the unknown criteria, from one dictionary (MISSING_INFO_OF_CODE), e.g. `call.trl`. */
  missingInfo: MissingInfo[];
  titleHits: string[];
  bodyHits: string[];
}

/**
 * NG-629: a list row as the route sends it. On a plan with a monthly check limit, a call not opened
 * this month goes out `locked`: what it is, whether it is recommended and which information is missing
 * (NG-634: a recommendation is never shown without that), but not the verdict, the score or the
 * reasons. POST /api/m0/open-calls/check opens it.
 */
export type CallFitListItem =
  | (CallFitItem & { locked: false })
  | (Pick<CallFitItem, 'identifier' | 'title' | 'recommended' | 'deadline' | 'deadlineTz' | 'missingInfo'> & { locked: true });

/** Built field by field, so a field added to CallFitItem stays out of a locked row until it is listed here. */
export function listItemOf(item: CallFitItem, open: boolean): CallFitListItem {
  if (open) return { ...item, locked: false };
  const { identifier, title, recommended, deadline, deadlineTz, missingInfo } = item;
  return { identifier, title, recommended, deadline, deadlineTz, missingInfo, locked: true };
}

const STATUS_OF_BLOCK: Record<string, CallFitStatus> = {
  ULKE_UYGUN_DEGIL: 'country_not_eligible',
  KURUM_TURU_UYGUN_DEGIL: 'applicant_type_not_eligible',
};

/**
 * NG-648 item 5: the one dictionary for `missingInfo` (the FE contract). Every code an unknown criterion
 * can carry (UnknownCriterionCode, src/lib/scoring/call-rule-score.ts) maps to one dotted name. Before NG-648
 * three of them went out raw (`KISIT_KAYDI_YOK`, `KAYIT_YOK`, and the profile codes) and one was dotted
 * (`call.trl`). The old codes are listed in docs/agent-results/NG-648-coe-gnd.md. NG-654: an unknown
 * criterion carries only UnknownCriterionCode, and the table is typed as a Record over it, so a missing
 * entry fails the build. The run-time guard below stays for values that arrive untyped (e.g. JSON).
 */
export type MissingInfo =
  | 'call.eligibleCountries'
  | 'call.eligibleApplicantTypes'
  | 'call.trl'
  | 'profile.country'
  | 'profile.orgType'
  | 'profile.trlRange'
  | 'profile.keywords';

const MISSING_INFO_OF_CODE: Record<UnknownCriterionCode, MissingInfo> = {
  PROFIL_ULKE_YOK: 'profile.country',
  KISIT_KAYDI_YOK: 'call.eligibleCountries',
  KAYIT_YOK: 'call.eligibleApplicantTypes',
  PROFIL_KURUM_YOK: 'profile.orgType',
  PROFIL_TRL_YOK: 'profile.trlRange',
  TRL_BILINMIYOR: 'call.trl',
  PROFIL_ANAHTAR_YOK: 'profile.keywords',
};

/** The dictionary entry of an unknown criterion's code. A code outside the table is a programming error. */
export function missingInfoOf(code: UnknownCriterionCode): MissingInfo {
  if (!Object.hasOwn(MISSING_INFO_OF_CODE, code)) throw new Error(`call-fit: no missingInfo entry for code ${code}`);
  return MISSING_INFO_OF_CODE[code];
}

function statusOf(score: RuleScoreV2): CallFitStatus {
  for (const reason of score.blockReasons) {
    const status = STATUS_OF_BLOCK[reason];
    if (status) return status;
  }
  if (score.criteria.some((c) => c.code === 'TRL_BILINMIYOR')) return 'call_trl_unknown';
  return 'scored';
}

/** The call's own eligibility fields as stored on `Topic.eligibility` (see call-fit-data.ts). */
export interface CallEligibility {
  restricted: string | null;
  countriesExcluded: string[];
}

/** A call as the M0 score reads it: the rule-score input plus its eligibility and deadlines with their tz. */
export interface CallFitCall extends RuleCallV2 {
  eligibility?: CallEligibility | null;
  /** `Topic.deadlines` entries, each with the timezone of its own row. */
  deadlines?: readonly { at: string; tz: string }[];
}

/**
 * NG-634 O-1: the country rule of the shared scorer reads only `eligibleCountries`. A call can also
 * exclude a country (`countriesExcluded`) or be restricted to EU/EEA/CH (`restricted`); `isCountryEligible`
 * (the G0 gate's rule) decides those. Applied only when the tenant country is known and the call records
 * such a rule: no country or no rule is "unknown", never a block. An explicit `eligibleCountries` list
 * already decided by the scorer is kept.
 */
function withEligibilityVerdict(profile: RuleProfile, call: CallFitCall, raw: RuleScoreV2): RuleScoreV2 {
  const rule = call.eligibility;
  if (!profile.country || !rule) return raw;
  const hasRule = rule.countriesExcluded.length > 0 || (rule.restricted ?? '').trim() !== '';
  if (!hasRule) return raw;
  const current = raw.criteria.find((c) => c.criterion === 'country');
  if (!current) return raw;
  const eligible = isCountryEligible(profile.country, rule).eligible;
  // NG-634 B-3: isCountryEligible reads only EU_EEA_CH_ONLY. Any other restriction label is not a rule it
  // can apply, so a tenant not on the exclusion list is "eligible" only by default: keep the call unknown.
  const restriction = (rule.restricted ?? '').trim().toUpperCase();
  const readsRestriction = restriction === '' || restriction === 'EU_EEA_CH_ONLY';
  if (eligible && !readsRestriction) return raw;
  if (eligible && current.state !== 'unknown') return raw;
  if (!eligible && current.state === 'blocked') return raw;
  const country: CriterionResult = eligible
    ? { criterion: 'country', state: 'scored', points: RULE_WEIGHTS.country, max: RULE_WEIGHTS.country, code: 'ULKE_UYGUN' }
    : { criterion: 'country', state: 'blocked', points: 0, max: RULE_WEIGHTS.country, code: 'ULKE_UYGUN_DEGIL' };
  const criteria = raw.criteria.map((c) => (c.criterion === 'country' ? country : c));
  const known = criteria.filter((c) => c.state !== 'unknown');
  const knownWeight = known.reduce((sum, c) => sum + c.max, 0);
  const earned = criteria.reduce((sum, c) => sum + c.points, 0);
  const blockReasons = criteria.filter((c) => c.state === 'blocked').map((c) => c.code);
  return {
    ...raw,
    criteria,
    knownWeight,
    score: knownWeight === 0 ? null : Math.round((earned / knownWeight) * 100),
    confident: knownWeight >= CONFIDENT_WEIGHT,
    blocked: blockReasons.length > 0,
    blockReasons,
  };
}

/** The deadline's timezone: the row of the nearest upcoming deadline; the Brussels default for rows without one. */
function timezoneOfNearest(deadlines: CallFitCall['deadlines'], nearest: string | null): string {
  if (!nearest) return CALL_FIT_TIMEZONE;
  return deadlines?.find((d) => d.at === nearest)?.tz ?? CALL_FIT_TIMEZONE;
}

/**
 * Scores every call for the profile and returns the list in display order: recommendations first
 * (not blocked, topic hit, score >= CALL_FIT_RECOMMEND_MIN_SCORE), then everything else in the same ranking.
 * A call below the threshold is never placed among the recommendations.
 */
export type ScoredCall = { item: CallFitItem; raw: RuleScoreV2 };

/**
 * One call scored for the profile. Pure: the same profile, call and `now` always give the same item.
 * NG-664: split out of `scoreOpenCalls` so the queued scoring (`scoreOpenCallsQueued`) runs the same code.
 */
export function scoreCallItem(profile: RuleProfile, call: CallFitCall, now: string): ScoredCall {
  const raw = withEligibilityVerdict(profile, call, scoreCallForProfileV2(profile, call, now, { glossary: TR_EN_TERMS }));
  const status = statusOf(raw);
  // A call with no keyword hit is not a recommendation, even when country and TRL fit: the topic is
  // what the tenant asked for. The score itself is unchanged; this only decides the badge and order.
  // NG-634 Ö-3: "blocked" comes from the scorer's own block reasons, not from the status text.
  const topicHit = raw.titleHits.length + raw.bodyHits.length > 0;
  const recommended = !raw.blocked && topicHit && (raw.score ?? 0) >= CALL_FIT_RECOMMEND_MIN_SCORE;
  const unknown = raw.criteria.filter((c): c is UnknownCriterionResult => c.state === 'unknown');
  const item: CallFitItem = {
    identifier: call.identifier,
    title: call.title,
    status,
    score: raw.score,
    recommended,
    deadline: raw.nearestUpcoming,
    deadlineTz: timezoneOfNearest(call.deadlines, raw.nearestUpcoming),
    criteria: raw.criteria.map((c) => ({
      criterion: c.criterion,
      state: c.state,
      points: c.points,
      max: c.max,
      code: c.code,
    })),
    countedCriteria: raw.criteria.filter((c) => c.state === 'scored').map((c) => c.criterion),
    unknownCriteria: unknown.map((c) => c.criterion),
    missingInfo: unknown.map((c) => missingInfoOf(c.code)),
    titleHits: raw.titleHits,
    bodyHits: raw.bodyHits,
  };
  return { item, raw };
}

/** Display order over scored calls, and how many are recommendations (pure). */
export function orderScored(scored: readonly ScoredCall[]): { items: CallFitItem[]; recommendedCount: number } {
  const sorted = [...scored].sort((a, b) => {
    const rec = Number(b.item.recommended) - Number(a.item.recommended);
    if (rec !== 0) return rec;
    return compareRuleScoresV2(a.raw, b.raw) || a.item.identifier.localeCompare(b.item.identifier);
  });

  return {
    items: sorted.map((s) => s.item),
    recommendedCount: sorted.filter((s) => s.item.recommended).length,
  };
}

/**
 * Scores every call for the profile and returns the list in display order: recommendations first
 * (not blocked, topic hit, score >= CALL_FIT_RECOMMEND_MIN_SCORE), then everything else in the same ranking.
 * A call below the threshold is never placed among the recommendations. Synchronous: the check route uses it.
 */
export function scoreOpenCalls(
  profile: RuleProfile,
  calls: readonly CallFitCall[],
  now: string,
): { items: CallFitItem[]; recommendedCount: number } {
  return orderScored(calls.map((call) => scoreCallItem(profile, call, now)));
}

/**
 * NG-664: the same result as `scoreOpenCalls`, computed in the process-wide scoring queue. Each call is scored
 * in its own turn of the event loop (`yieldTurn` between calls), so 300 requests do not block the loop for
 * seconds at a time. Holds no database connection: the caller reads the calls before, and writes after.
 * NG-667: `signal` is the request's signal. A job whose client has gone is skipped before it starts, and stops
 * between two calls if the client goes while it runs. Only that job stops; the queue goes on.
 */
export async function scoreOpenCallsQueued(
  profile: RuleProfile,
  calls: readonly CallFitCall[],
  now: string,
  signal?: AbortSignal,
): Promise<{ items: CallFitItem[]; recommendedCount: number }> {
  return enqueue(async () => {
    const scored: ScoredCall[] = [];
    for (const call of calls) {
      if (signal?.aborted) throw signal.reason;
      scored.push(scoreCallItem(profile, call, now));
      await yieldTurn();
    }
    return orderScored(scored);
  }, signal);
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
