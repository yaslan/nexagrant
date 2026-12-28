/**
 * NG-628 (M0 Faz A, 3. tur) — rule v2. Pure, no I/O.
 *
 * v2 changes ONE thing against v1 (call-rule-score.ts, which stays as it is): the TOPIC rule.
 * Keyword hits in the title and hits in the rest of the call text (call title, keyword list,
 * description) are counted apart:
 *
 *   titleFraction = min(T, 2) / 2          T = profile keywords found in the title
 *   bodyFraction  = min(B, 3) / 3          B = profile keywords found only outside the title
 *   topicFraction = min(1, titleFraction + 0.5 * bodyFraction)
 *   topic points  = round(40 * topicFraction)
 *
 * Country, applicant type and TRL are scored exactly as in v1 (scoreCallForProfile).
 * Ranking: not blocked first; then confident; then score (desc); then title hits (desc);
 * then nearest upcoming deadline (asc); then identifier.
 *
 * The design was written in scripts/m0-measure/CRITERIA-2.md before any v2 run.
 */

import { foldTerm, normalizeKeywordList, scoreCallForProfile, RULE_WEIGHTS, CONFIDENT_WEIGHT,
  type CriterionResult, type RuleCall, type RuleProfile, type RuleScoreOptions } from '@/lib/scoring/call-rule-score';

export const CALL_RULE_SCORE_V2_VERSION = 'call-rule-2';

/**
 * Single words so common in EU call texts that they say little about a topic. A profile keyword
 * that is exactly one of these (folded) never counts as a hit on its own. Multi-word keywords that
 * contain them ("dijital sağlık") are unaffected. Added in the 5. round; no effect on P4-P6, which
 * use none of these words.
 */
export const GENERIC_KEYWORDS: ReadonlySet<string> = new Set(
  [
    'dijital', 'digital', 'sürdürülebilir', 'sustainable', 'yönetim', 'management',
    'inovasyon', 'innovation', 'yenilikçi', 'innovative', 'sosyal', 'social', 'proje', 'project',
  ].map(foldTerm),
);

export interface RuleCallV2 extends RuleCall {
  /** Deadlines as stored on `Topic.deadlines` (ISO `at`). Used only for the tie-break. */
  deadlineAts?: readonly string[];
}

export interface RuleScoreV2 {
  identifier: string;
  score: number | null;
  criteria: CriterionResult[];
  knownWeight: number;
  confident: boolean;
  blocked: boolean;
  blockReasons: string[];
  titleHits: string[];
  bodyHits: string[];
  nearestUpcoming: string | null;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function termInText(foldedText: string, foldedTerm: string): boolean {
  if (!foldedTerm) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(foldedTerm)}`, 'u').test(foldedText);
}

function foldedGlossary(glossary: RuleScoreOptions['glossary']): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [key, terms] of Object.entries(glossary ?? {})) {
    const k = foldTerm(key);
    out.set(k, [...(out.get(k) ?? []), ...terms.map(foldTerm).filter(Boolean)]);
  }
  return out;
}

/** Points for the topic criterion under v2 (pure, exported for tests). */
export function topicPointsV2(titleHits: number, bodyHits: number): number {
  const titleFraction = Math.min(titleHits, 2) / 2;
  const bodyFraction = Math.min(bodyHits, 3) / 3;
  const fraction = Math.min(1, titleFraction + 0.5 * bodyFraction);
  return Math.round(RULE_WEIGHTS.topic * fraction);
}

/** The nearest deadline at or after `now` (ISO UTC strings compare lexically). */
export function nearestUpcomingDeadline(deadlineAts: readonly string[] | undefined, now: string): string | null {
  const upcoming = (deadlineAts ?? []).filter((at) => at >= now).sort();
  return upcoming[0] ?? null;
}

export function scoreCallForProfileV2(
  profile: RuleProfile,
  call: RuleCallV2,
  now: string,
  options: RuleScoreOptions = {},
): RuleScoreV2 {
  const base = scoreCallForProfile(profile, call, options);
  const keywords = [...new Set(profile.keywords.map(foldTerm).filter(Boolean))];
  const glossary = foldedGlossary(options.glossary);
  const titleText = foldTerm(call.title);
  const bodyText = foldTerm(
    [call.callTitle ?? '', ...normalizeKeywordList(call.keywords), call.description ?? ''].join(' \n '),
  );
  const matches = (text: string, keyword: string): boolean =>
    [keyword, ...(glossary.get(keyword) ?? [])].some((term) => termInText(text, term));

  const titleHits: string[] = [];
  const bodyHits: string[] = [];
  for (const keyword of keywords) {
    // A generic word alone is not a topic match (see GENERIC_KEYWORDS). Multi-word keys are never split.
    if (GENERIC_KEYWORDS.has(keyword)) continue;
    if (matches(titleText, keyword)) titleHits.push(keyword);
    else if (matches(bodyText, keyword)) bodyHits.push(keyword);
  }

  const topicPoints = keywords.length === 0 ? 0 : topicPointsV2(titleHits.length, bodyHits.length);
  const criteria: CriterionResult[] = base.criteria.map((c) =>
    c.criterion === 'topic'
      ? {
          ...c,
          points: topicPoints,
          code: titleHits.length + bodyHits.length === 0 ? 'KONU_ORTUSMUYOR' : titleHits.length > 0 ? 'KONU_BASLIKTA' : 'KONU_ACIKLAMADA',
        }
      : c,
  );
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
    titleHits,
    bodyHits,
    nearestUpcoming: nearestUpcomingDeadline(call.deadlineAts, now),
  };
}

export function compareRuleScoresV2(a: RuleScoreV2, b: RuleScoreV2): number {
  if (a.blocked !== b.blocked) return a.blocked ? 1 : -1;
  if (a.confident !== b.confident) return a.confident ? -1 : 1;
  const sa = a.score ?? -1;
  const sb = b.score ?? -1;
  if (sa !== sb) return sb - sa;
  if (a.titleHits.length !== b.titleHits.length) return b.titleHits.length - a.titleHits.length;
  const da = a.nearestUpcoming ?? '\uffff';
  const db = b.nearestUpcoming ?? '\uffff';
  if (da !== db) return da < db ? -1 : 1;
  return a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0;
}

export function rankRuleScoresV2(scores: readonly RuleScoreV2[]): RuleScoreV2[] {
  return [...scores].sort(compareRuleScoresV2);
}
