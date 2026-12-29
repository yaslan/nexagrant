/**
 * NG-628 (M0 Faz A) — rule-based fit of one open call against one tenant profile.
 *
 * Pure: no database, no I/O, no AI call. The score is a sum of four rules, each either
 * scored, unknown or blocked:
 *
 *   country        25  the tenant's country is admitted by the call's eligible countries
 *   applicant type 15  the tenant's organisation type is one the call names
 *   TRL            20  the call's TRL is inside (or near) the tenant's TRL range
 *   topic          40  profile keywords found in the call text (3 hits = full)
 *
 * Rules for what is not known:
 *   - An unknown criterion is never a zero. It is left out of the score; the score is the
 *     earned points over the weight of the criteria that were known (`knownWeight`).
 *   - `confident` is true when the known weight is at least CONFIDENT_WEIGHT. A call that
 *     is only known on one rule can still score 100, but it is not confident and ranks below.
 *   - A blocked criterion (the call excludes the tenant) is not hidden: the call keeps its
 *     score and carries the reason in `blockReasons`; ranking puts it after the others.
 *
 * The TRL term reuses `trlFit` (src/lib/scoring/trl-fit.ts) and the country term reuses
 * `countryEligibilityTokens` (src/lib/calls-filters.ts), so the rules match the calls API.
 * The M18 matcher (src/modules/m18/server/matching.ts) is not imported: its rules are
 * the consultancy's client matching, a different question.
 */

import { countryEligibilityTokens } from '@/lib/calls-filters';
import { callTrlRangeOf, trlFit } from '@/lib/scoring/trl-fit';

export const CALL_RULE_SCORE_VERSION = 'call-rule-1';

export const RULE_WEIGHTS = { country: 25, applicantType: 15, trl: 20, topic: 40 } as const;
export type RuleCriterion = keyof typeof RULE_WEIGHTS;

/** Keyword hits that earn the full topic weight (same as M18 `keywordsForFull`). */
export const TOPIC_HITS_FOR_FULL = 3;

/** Known weight from which a score counts as confident (0..100 scale). */
export const CONFIDENT_WEIGHT = 50;

export type CriterionState = 'scored' | 'unknown' | 'blocked';

/** The codes of an unknown criterion (state 'unknown'). The only codes `missingInfo` can be built from. */
export type UnknownCriterionCode =
  | 'PROFIL_ULKE_YOK'
  | 'KISIT_KAYDI_YOK'
  | 'KAYIT_YOK'
  | 'PROFIL_KURUM_YOK'
  | 'PROFIL_TRL_YOK'
  | 'TRL_BILINMIYOR'
  | 'PROFIL_ANAHTAR_YOK';

/** The codes of a scored or blocked criterion. */
export type KnownCriterionCode =
  | 'ULKE_UYGUN'
  | 'ULKE_UYGUN_DEGIL'
  | 'KURUM_TURU_UYGUN'
  | 'KURUM_TURU_UYGUN_DEGIL'
  | 'TRL_UYUMLU'
  | 'TRL_UYUMSUZ'
  | 'KONU_ORTUSMUYOR'
  | 'KONU_ORTUSUYOR'
  | 'KONU_KISMEN'
  | 'KONU_BASLIKTA'
  | 'KONU_ACIKLAMADA';

/**
 * Every code a criterion can carry (NG-648 N-1, NG-654). Built from the two lists above, so a new code is added
 * to one of them and the compiler then checks each place that builds a result.
 */
export type CriterionCode = UnknownCriterionCode | KnownCriterionCode;

interface CriterionResultBase {
  criterion: RuleCriterion;
  points: number;
  max: number;
}

/**
 * One criterion's result (NG-654). An unknown criterion carries only an UnknownCriterionCode, so a code that
 * is not in that list cannot be written into an unknown result: the build fails, not the route at run time.
 */
export type CriterionResult =
  | (CriterionResultBase & {
      state: 'scored' | 'blocked';
      /** Stable code, e.g. ULKE_UYGUN, KONU_KISMEN. */
      code: KnownCriterionCode;
    })
  | (CriterionResultBase & {
      state: 'unknown';
      /** Stable code, e.g. KISIT_KAYDI_YOK, PROFIL_ULKE_YOK. */
      code: UnknownCriterionCode;
    });

export type UnknownCriterionResult = Extract<CriterionResult, { state: 'unknown' }>;

export interface RuleProfile {
  /** ISO 3166-1 alpha-2 of the tenant (`Tenant.country`). */
  country: string | null;
  /** OrgType enum name (`Tenant.orgType`), e.g. "UNIVERSITY". */
  orgType: string | null;
  /** `TenantProfile.trlRange` as [min, max]; null when the profile has none. */
  trlRange: readonly [number, number] | null;
  /** `TenantProfile.keywords`, in the language the tenant wrote them. */
  keywords: readonly string[];
}

export interface RuleCall {
  identifier: string;
  title: string;
  callTitle?: string | null;
  /** As stored on `Topic.keywords`; may hold JSON-encoded lists (see normalizeKeywordList). */
  keywords: readonly unknown[];
  description?: string | null;
  /** `Topic.eligibility.eligibleCountries`; null or [] = no restriction recorded. */
  eligibleCountries: readonly string[] | null;
  /** `Call.eligibleApplicantTypes`; [] = not recorded. */
  eligibleApplicantTypes: readonly string[];
  /** `Topic.trl`, 1..9 or null. */
  trl: number | null;
}

export interface RuleScoreOptions {
  /** Optional term glossary: folded profile keyword → English terms to try as well. */
  glossary?: Readonly<Record<string, readonly string[]>>;
}

export interface RuleScore {
  identifier: string;
  /** 0..100 over the known weight; null when no criterion was known. */
  score: number | null;
  criteria: CriterionResult[];
  knownWeight: number;
  confident: boolean;
  blocked: boolean;
  blockReasons: string[];
  /** Keyword hits behind the topic criterion (folded profile keywords that matched). */
  topicHits: string[];
}

/**
 * NG-664: short strings (profile keywords, glossary terms) are folded once per string. The scorer folded every
 * profile keyword again for every call (about 85% of the scoring CPU). Folding is pure, so a memo hit is the same
 * text. Long strings (whole call texts) are not kept: they are memoised per call by `callTextPartsOf`.
 */
const FOLD_MEMO_MAX_LENGTH = 200;
const FOLD_MEMO_CAP = 20000;
const foldMemo = new Map<string, string>();

/** Lower-case, Turkish-aware, diacritics removed, one space between words. Used on both sides. */
export function foldTerm(value: string): string {
  if (value.length > FOLD_MEMO_MAX_LENGTH) return foldTermUncached(value);
  const cached = foldMemo.get(value);
  if (cached !== undefined) return cached;
  const folded = foldTermUncached(value);
  if (foldMemo.size >= FOLD_MEMO_CAP) foldMemo.clear();
  foldMemo.set(value, folded);
  return folded;
}

function foldTermUncached(value: string): string {
  return value
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * `Topic.keywords` is a text array, but the SEDIA adapter stores some topics' keyword list
 * as one JSON-encoded string ('["a","b"]') — seen on 254 of 300 topics on 27.12.2026.
 * This flattens both shapes, drops empty entries and the literal "[]".
 */
export function normalizeKeywordList(raw: readonly unknown[]): string[] {
  // NG-664: a record whose keyword column is not a list (null, a bare string) is no keywords at all; it must
  // not throw and take the whole open-calls list down with it.
  const out: string[] = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          for (const inner of parsed) if (typeof inner === 'string' && inner.trim()) out.push(inner.trim());
        }
        continue;
      } catch {
        // Not JSON after all: keep the text as one keyword below.
      }
    }
    if (trimmed && trimmed !== '[]') out.push(trimmed);
  }
  return out;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * NG-664: one compiled RegExp per folded term. The old code built a new RegExp for every term of every call
 * (1065 calls × every keyword × every glossary term per request). A non-global RegExp's `test` keeps no state.
 */
const TERM_REGEX_CAP = 5000;
const termRegexMemo = new Map<string, RegExp>();
function termRegex(foldedTerm: string): RegExp {
  let re = termRegexMemo.get(foldedTerm);
  if (!re) {
    if (termRegexMemo.size >= TERM_REGEX_CAP) termRegexMemo.clear();
    re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(foldedTerm)}`, 'u');
    termRegexMemo.set(foldedTerm, re);
  }
  return re;
}

/** Term at the start of a word: "city" matches "City networks", not "capacity". */
function termInText(foldedText: string, foldedTerm: string): boolean {
  if (!foldedTerm) return false;
  return termRegex(foldedTerm).test(foldedText);
}

/**
 * NG-664: the folded texts of one call and the term hits already found in them. A call's text does not
 * depend on the tenant, so the same call is folded once and its hits are reused by every request and tenant
 * that scores it. Keyed by the call identifier and used only while the raw text fields are unchanged (see CallTextEntry).
 */
export interface CallTextParts {
  /** Folded title (the title criterion of v2). */
  title: string;
  /** Folded call title, keyword list and description, without the title (the body criterion of v2). */
  body: string;
  /** Folded title, call title, keyword list and description (the topic criterion of v1). */
  full: string;
  hits: Map<string, boolean>;
}

const CALL_TEXT_CAP = 4096;
const HITS_PER_CALL_CAP = 512;

/**
 * One memo entry per call identifier, kept only while the raw fields it was built from are unchanged. The check is
 * a field-by-field comparison of the raw values (no serialisation of the whole text per request), so a changed
 * title, description or keyword list is never answered from an older entry.
 */
interface CallTextEntry {
  title: string;
  callTitle: string;
  description: string;
  keywords: readonly string[];
  parts: CallTextParts;
}
const callTextMemo = new Map<string, CallTextEntry>();

/** The raw keyword values as strings; null when an item is not a string (such a call is folded, not memoised). */
function plainKeywords(raw: readonly unknown[]): string[] | null {
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    out.push(item);
  }
  return out;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

export function callTextPartsOf(call: RuleCall): CallTextParts {
  const callTitle = call.callTitle ?? '';
  const description = call.description ?? '';
  const raw = Array.isArray(call.keywords) ? plainKeywords(call.keywords) : null;
  const memo = raw !== null ? callTextMemo.get(call.identifier) : undefined;
  if (
    raw !== null &&
    memo !== undefined &&
    memo.title === call.title &&
    memo.callTitle === callTitle &&
    memo.description === description &&
    sameList(memo.keywords, raw)
  ) {
    return memo.parts;
  }
  const keywords = normalizeKeywordList(call.keywords);
  const parts: CallTextParts = {
    title: foldTerm(call.title),
    body: foldTerm([callTitle, ...keywords, description].join(' \n ')),
    full: foldTerm([call.title, callTitle, ...keywords, description].join(' \n ')),
    hits: new Map<string, boolean>(),
  };
  if (raw !== null) {
    if (callTextMemo.size >= CALL_TEXT_CAP) callTextMemo.clear();
    callTextMemo.set(call.identifier, { title: call.title, callTitle, description, keywords: raw, parts });
  }
  return parts;
}

/** Whether `foldedTerm` starts a word in one of the call's texts. Memoised per call; same answer as termInText. */
export function termHitIn(parts: CallTextParts, field: 'title' | 'body' | 'full', foldedTerm: string): boolean {
  const key = `${field}\u0000${foldedTerm}`;
  const cached = parts.hits.get(key);
  if (cached !== undefined) return cached;
  const hit = termInText(parts[field], foldedTerm);
  if (parts.hits.size >= HITS_PER_CALL_CAP) parts.hits.clear();
  parts.hits.set(key, hit);
  return hit;
}

/**
 * Folded glossary memo (NG-648). The glossary is the same object for every call and every tenant, and
 * folding it cost ~0.8 ms per call per scorer pass (80% of a 1065-call scoring run). Keyed by the object,
 * so a different glossary object gets its own entry; a glossary must not be mutated after it is passed in.
 */
const foldedGlossaryMemo = new WeakMap<object, Map<string, string[]>>();

/** Glossary keys and values folded the same way as the text, so "Yapay Zeka" and "yapay zeka" meet. */
export function foldedGlossary(glossary: RuleScoreOptions['glossary']): ReadonlyMap<string, readonly string[]> {
  if (!glossary) return new Map<string, string[]>();
  const memo = foldedGlossaryMemo.get(glossary);
  if (memo) return memo;
  const out = new Map<string, string[]>();
  for (const [key, terms] of Object.entries(glossary)) {
    const k = foldTerm(key);
    out.set(k, [...(out.get(k) ?? []), ...terms.map(foldTerm).filter(Boolean)]);
  }
  foldedGlossaryMemo.set(glossary, out);
  return out;
}

const result = (
  criterion: RuleCriterion,
  state: 'scored' | 'blocked',
  code: KnownCriterionCode,
  points = 0,
): CriterionResult => ({ criterion, state, points, max: RULE_WEIGHTS[criterion], code });

const unknownResult = (criterion: RuleCriterion, code: UnknownCriterionCode): CriterionResult => ({
  criterion,
  state: 'unknown',
  points: 0,
  max: RULE_WEIGHTS[criterion],
  code,
});

function countryRule(profile: RuleProfile, call: RuleCall): CriterionResult {
  if (!profile.country) return unknownResult('country', 'PROFIL_ULKE_YOK');
  const listed = call.eligibleCountries ?? [];
  if (listed.length === 0) return unknownResult('country', 'KISIT_KAYDI_YOK');
  const admitted = countryEligibilityTokens(profile.country.toUpperCase()).some((token) => listed.includes(token));
  return admitted
    ? result('country', 'scored', 'ULKE_UYGUN', RULE_WEIGHTS.country)
    : result('country', 'blocked', 'ULKE_UYGUN_DEGIL');
}

function applicantTypeRule(profile: RuleProfile, call: RuleCall): CriterionResult {
  if (call.eligibleApplicantTypes.length === 0) return unknownResult('applicantType', 'KAYIT_YOK');
  if (!profile.orgType) return unknownResult('applicantType', 'PROFIL_KURUM_YOK');
  const wanted = profile.orgType.trim().toUpperCase();
  const named = call.eligibleApplicantTypes.some((code) => code.trim().toUpperCase() === wanted);
  return named
    ? result('applicantType', 'scored', 'KURUM_TURU_UYGUN', RULE_WEIGHTS.applicantType)
    : result('applicantType', 'blocked', 'KURUM_TURU_UYGUN_DEGIL');
}

function trlRule(profile: RuleProfile, call: RuleCall): CriterionResult {
  if (!profile.trlRange) return unknownResult('trl', 'PROFIL_TRL_YOK');
  const callRange = callTrlRangeOf(call.trl);
  if (!callRange) return unknownResult('trl', 'TRL_BILINMIYOR');
  // The profile edge nearest to the call's TRL; inside the range this is the TRL itself (factor 1).
  const [lo, hi] = profile.trlRange;
  const nearest = Math.min(Math.max(callRange[0], lo), hi);
  const fit = trlFit(nearest, callRange);
  const factor = fit.trlFactor ?? 0;
  const points = Math.round(RULE_WEIGHTS.trl * factor);
  return result('trl', 'scored', factor === 1 ? 'TRL_UYUMLU' : 'TRL_UYUMSUZ', points);
}

function topicRule(profile: RuleProfile, call: RuleCall, options: RuleScoreOptions): { rule: CriterionResult; hits: string[] } {
  const keywords = [...new Set(profile.keywords.map(foldTerm).filter(Boolean))];
  if (keywords.length === 0) return { rule: unknownResult('topic', 'PROFIL_ANAHTAR_YOK'), hits: [] };
  const parts = callTextPartsOf(call);
  const glossary = foldedGlossary(options.glossary);
  const hits = keywords.filter((keyword) => {
    const candidates = [keyword, ...(glossary.get(keyword) ?? [])];
    return candidates.some((term) => termHitIn(parts, 'full', term));
  });
  const points = Math.round((RULE_WEIGHTS.topic * Math.min(hits.length, TOPIC_HITS_FOR_FULL)) / TOPIC_HITS_FOR_FULL);
  const code = hits.length === 0 ? 'KONU_ORTUSMUYOR' : hits.length >= TOPIC_HITS_FOR_FULL ? 'KONU_ORTUSUYOR' : 'KONU_KISMEN';
  return { rule: result('topic', 'scored', code, points), hits };
}

/** Scores one call for one profile. Pure. */
export function scoreCallForProfile(
  profile: RuleProfile,
  call: RuleCall,
  options: RuleScoreOptions = {},
): RuleScore {
  const topic = topicRule(profile, call, options);
  const criteria: CriterionResult[] = [
    countryRule(profile, call),
    applicantTypeRule(profile, call),
    trlRule(profile, call),
    topic.rule,
  ];
  const known = criteria.filter((c) => c.state !== 'unknown');
  const knownWeight = known.reduce((sum, c) => sum + c.max, 0);
  const earned = criteria.reduce((sum, c) => sum + c.points, 0);
  const blockReasons = criteria.filter((c) => c.state === 'blocked').map((c) => c.code);
  return {
    identifier: call.identifier,
    score: knownWeight === 0 ? null : Math.round((earned / knownWeight) * 100),
    criteria,
    knownWeight,
    confident: knownWeight >= CONFIDENT_WEIGHT,
    blocked: blockReasons.length > 0,
    blockReasons,
    topicHits: topic.hits,
  };
}

/**
 * Order for the list: not blocked first; then confident; then higher score (null last);
 * then identifier, so equal inputs always give the same order.
 */
export function compareRuleScores(a: RuleScore, b: RuleScore): number {
  if (a.blocked !== b.blocked) return a.blocked ? 1 : -1;
  if (a.confident !== b.confident) return a.confident ? -1 : 1;
  const sa = a.score ?? -1;
  const sb = b.score ?? -1;
  if (sa !== sb) return sb - sa;
  return a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0;
}

export function rankRuleScores(scores: readonly RuleScore[]): RuleScore[] {
  return [...scores].sort(compareRuleScores);
}
