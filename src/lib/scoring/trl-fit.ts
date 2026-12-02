/**
 * NG-46 — TRL fit adjustment for a call score.
 *
 * Pure function, no DB and no I/O. It takes a base score (0..100, from whatever
 * scorer the caller already has) and scales it by how far the idea's TRL sits
 * outside the call's expected TRL range:
 *
 *   distance = 0 when the idea TRL is inside [lo, hi], otherwise the number of
 *              TRL steps to the nearest end of the range
 *   factor   = max(0, 1 - distance / (TRL_MAX - TRL_MIN))   (1 inside, 0 at 8 steps off)
 *   score    = round(base * factor)
 *
 * What is deliberately not here:
 *   - No call TRL is invented. The call side is `Topic.trl` (NG-46, K-587827 = B),
 *     nullable and filled by hand: src/lib/adapters/sedia.ts maps none. Read it
 *     through `callTrlRangeOf`. When it is unknown, the TRL term is not applied at
 *     all: `trlFactor` is null and the score is returned unchanged. An unknown TRL
 *     is not a zero.
 *   - No tenant range is used here. `TenantProfile.trlRange` is the company's own
 *     range, not a property of the call.
 *   - No weight is set on the TRL term against the other score parts; that is a
 *     product decision and is left to the caller.
 */

import { TRL_MAX, TRL_MIN } from '@/lib/project-ideas/validate';

export const TRL_FIT_VERSION = 'trl-fit-1';

export type TrlFitReason = 'scored' | 'call_trl_unknown' | 'idea_trl_missing';

export interface TrlFitResult {
  /** The base score after the TRL term, 0..base. */
  score: number;
  /** 0..1 multiplier, or null when no TRL term was applied. */
  trlFactor: number | null;
  reason: TrlFitReason;
  version: typeof TRL_FIT_VERSION;
}

function isValidIdeaTrl(trl: number | null): trl is number {
  return (
    typeof trl === 'number' &&
    Number.isInteger(trl) &&
    trl >= TRL_MIN &&
    trl <= TRL_MAX
  );
}

function distanceOutside(trl: number, [lo, hi]: readonly [number, number]): number {
  if (trl < lo) return lo - trl;
  if (trl > hi) return trl - hi;
  return 0;
}

/**
 * NG-46 (K-587827 = B): the call-side range for a topic's stored `Topic.trl`.
 * A single TRL is the range [trl, trl]. NULL, or anything that is not an integer
 * 1..9, is "not known" and returns null, so the TRL term stays neutral.
 */
export function callTrlRangeOf(topicTrl: number | null | undefined): readonly [number, number] | null {
  return isValidIdeaTrl(topicTrl ?? null) ? [topicTrl as number, topicTrl as number] : null;
}

/** The TRL term alone, without a base score: the multiplier and why. */
export function trlFit(
  ideaTrl: number | null,
  callTrlRange: readonly [number, number] | null
): Omit<TrlFitResult, 'score'> {
  if (!isValidIdeaTrl(ideaTrl)) {
    return { trlFactor: null, reason: 'idea_trl_missing', version: TRL_FIT_VERSION };
  }
  if (callTrlRange === null) {
    return { trlFactor: null, reason: 'call_trl_unknown', version: TRL_FIT_VERSION };
  }
  const distance = distanceOutside(ideaTrl, callTrlRange);
  return {
    trlFactor: Math.max(0, 1 - distance / (TRL_MAX - TRL_MIN)),
    reason: 'scored',
    version: TRL_FIT_VERSION,
  };
}

export function scoreWithTrlFit(
  baseScore: number,
  ideaTrl: number | null,
  callTrlRange: readonly [number, number] | null
): TrlFitResult {
  const fit = trlFit(ideaTrl, callTrlRange);
  return {
    ...fit,
    score: fit.trlFactor === null ? baseScore : Math.round(baseScore * fit.trlFactor),
  };
}
