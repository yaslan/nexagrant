/**
 * NG-485 — the expected TRL range a call text states ("TRL 6-8", "TRL 6 to 8",
 * "TRL 5", "TRL6–7", "Technology Readiness Level 6-8").
 *
 * Pure function, no DB and no I/O. It is read at display time from the call text
 * and is never written to `Topic.trl`: a stored `Topic.trl` always wins (the
 * caller checks it first). No number after a TRL word → null. Numbers outside
 * 1..9 or a reversed range (TRL 8-6) → that match is ignored, never guessed.
 */

export interface CallTrlRange {
  min: number;
  max: number;
}

const TRL_WORD = String.raw`(?:\bTRL(?![A-Za-z])|\bTechnology\s+Readiness\s+Level(?![A-Za-z]))`;
const TRL_PATTERN = new RegExp(
  String.raw`${TRL_WORD}\s*:?\s*(?:\(\s*TRL\s*\)\s*)?(\d{1,2})(?!\d)` +
    String.raw`(?:\s*(?:-|–|—|to(?![A-Za-z]))\s*(\d{1,2})(?!\d))?`,
  'gi'
);

/** The first TRL range in `text` whose numbers are valid; null when there is none. */
export function parseCallTrlRange(text: string | null | undefined): CallTrlRange | null {
  if (!text) return null;
  for (const match of text.matchAll(TRL_PATTERN)) {
    const first = Number(match[1]);
    const second = match[2] === undefined ? first : Number(match[2]);
    if (first < 1 || second > 9 || first > second) continue;
    return { min: first, max: second };
  }
  return null;
}
