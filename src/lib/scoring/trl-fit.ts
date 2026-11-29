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
 *   - No call TRL is invented. The schema has no call-side TRL (`Topic` and `Call`
 *     carry none, and src/lib/adapters/sedia.ts does not map one). When the call's
 *     range is unknown, the TRL term is not applied at all: `trlFactor` is null and
 *     the score is returned unchanged. An unknown TRL is not a zero.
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

export function scoreWithTrlFit(
  baseScore: number,
  ideaTrl: number | null,
  callTrlRange: readonly [number, number] | null
): TrlFitResult {
  if (!isValidIdeaTrl(ideaTrl)) {
    return { score: baseScore, trlFactor: null, reason: 'idea_trl_missing', version: TRL_FIT_VERSION };
  }
  if (callTrlRange === null) {
    return { score: baseScore, trlFactor: null, reason: 'call_trl_unknown', version: TRL_FIT_VERSION };
  }

  const distance = distanceOutside(ideaTrl, callTrlRange);
  const trlFactor = Math.max(0, 1 - distance / (TRL_MAX - TRL_MIN));
  return {
    score: Math.round(baseScore * trlFactor),
    trlFactor,
    reason: 'scored',
    version: TRL_FIT_VERSION,
  };
}
