/**
 * NG-485 — the expected TRL range a call text states ("TRL 6-8", "TRL 6 to 8",
 * "TRL 4 ile 6 arasında", "TRL 5", "TRL6–7", "Technology Readiness Level 6-8").
 *
 * Pure function, no DB and no I/O. The range is derived from the ORIGINAL (English)
 * SEDIA text, before any Turkish translation: the Turkish wording is not parsed, so
 * deriving it afterwards would lose the range. It is never written to `Topic.trl`;
 * a stored `Topic.trl` always wins (see `resolveTopicTrl`).
 *
 * Refused (null), never guessed:
 * - open-ended wording: "TRL 6+", "TRL 6 veya üzeri", "TRL 6 or above" → not one value;
 * - alternatives: "TRL 5 veya 6", "TRL 5 or 6", "TRL 5 ve TRL 6" → ambiguous;
 * - a TRL word with no number, numbers outside 1..9, a reversed range (TRL 8-6);
 * - a count, not a level: "TRL 2 projects funded" (skipped, the next match is tried).
 */

export interface CallTrlRange {
  min: number;
  max: number;
}

export type TopicTrlDisplay =
  | { kind: 'stored'; n: number }
  | { kind: 'range'; min: number; max: number }
  | { kind: 'unknown' };

const TRL_WORD = String.raw`(?:\bTRL(?![A-Za-z])|\bTechnology\s+Readiness\s+Level(?![A-Za-z]))`;
const RANGE_SEPARATOR = String.raw`(?:-|–|—|to(?![A-Za-z])|ile(?![A-Za-z])|ila(?![A-Za-z]))`;
const TRL_PATTERN = new RegExp(
  String.raw`${TRL_WORD}\s*:?\s*(?:\(\s*TRL\s*\)\s*)?(\d{1,2})(?!\d)` +
    String.raw`(?:\s*${RANGE_SEPARATOR}\s*(\d{1,2})(?!\d))?`,
  'gi'
);

/** Text right after a match that makes it open-ended: "+", "veya üzeri", "or above"… */
const OPEN_ENDED_TAIL =
  /^\s*(?:\+|(?:(?:ve|veya|ya\s+da|and|or)\s+)?(?:daha\s+)?(?:üzeri|üzerinde|üstü|yüksek|yukarı|above|higher|over|more))/i;

/** Text right after a match that makes it one of several alternatives: "veya 6", "or TRL 7". */
const ALTERNATIVE_TAIL = /^\s*(?:ve|veya|ya\s+da|or|and)\s*(?:\d|TRL\b|Technology\s+Readiness)/i;

/** Text right after a single number that makes it a count, not a level: "projects", "projeye". */
const COUNT_TAIL = /^\s*(?:projects?|proje\w*|calls?|grants?|awards?|funded|çağrı\w*|hibe\w*)/i;

/**
 * The first TRL range in `text` that is stated unambiguously; null when there is none
 * or when the first TRL statement is open-ended or an alternative (not guessed).
 */
export function parseCallTrlRange(text: string | null | undefined): CallTrlRange | null {
  if (!text) return null;
  for (const match of text.matchAll(TRL_PATTERN)) {
    const first = Number(match[1]);
    const hasRange = match[2] !== undefined;
    const second = hasRange ? Number(match[2]) : first;
    if (first < 1 || second > 9 || first > second) continue;

    const tail = text.slice((match.index ?? 0) + match[0].length);
    if (OPEN_ENDED_TAIL.test(tail) || ALTERNATIVE_TAIL.test(tail)) return null;
    if (!hasRange && COUNT_TAIL.test(tail)) continue;

    return { min: first, max: second };
  }
  return null;
}

/** Adds `trlRange` (derived from the original description) to each topic. */
export function withCallTrlRange<T extends { description?: string | null }>(
  topics: T[]
): Array<T & { trlRange: CallTrlRange | null }> {
  return topics.map((topic) => ({ ...topic, trlRange: parseCallTrlRange(topic.description) }));
}

/** What the calls page shows as "Expected TRL": a stored value always wins over the text. */
export function resolveTopicTrl(input: {
  trl?: number | null;
  trlRange?: CallTrlRange | null;
}): TopicTrlDisplay {
  if (typeof input.trl === 'number') return { kind: 'stored', n: input.trl };
  if (input.trlRange) return { kind: 'range', min: input.trlRange.min, max: input.trlRange.max };
  return { kind: 'unknown' };
}
