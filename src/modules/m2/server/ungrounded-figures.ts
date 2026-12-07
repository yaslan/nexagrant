/**
 * NG-456 B1: checks a concept-note section the model wrote without any
 * background text. The prompt tells the model to write no figures in that case,
 * but a prompt instruction is not enforced, so the output is scanned here before
 * the draft is returned.
 *
 * Pure functions only: no I/O, so the rules are unit-tested directly.
 */

/**
 * A digit, a percent sign, or a currency symbol or code. Currency codes are
 * matched in upper case only, so an English word such as "try" does not count.
 */
const FIGURE_PATTERN = /\d|%|€|£|₺|\$|\b(?:EUR|USD|GBP|TRY|TL)\b/;

/**
 * Money and percent words in Turkish and English, in any case. Matched as whole
 * words: the lookarounds use Unicode letter classes because JavaScript's `\b`
 * does not treat "ü" as a letter, so "yüzde" would never match with `\b`. This
 * keeps "Europe" and "Milyonlarca" from matching "euro" and "milyon".
 * Turkish suffixed forms ("avroya", "yüzdesi") are not matched; the prompt asks
 * for no figures, and this is a known gap.
 */
const FIGURE_WORD_PATTERN =
  /(?<!\p{L})(?:euro|avro|dolar|dollar|lira|sterlin|yüzde|percent|milyon|milyar|million|billion)(?!\p{L})/iu;

/** True when the text contains a digit, a percent sign, a currency mark, or a money or percent word. */
export function containsFigure(text: string): boolean {
  return FIGURE_PATTERN.test(text) || FIGURE_WORD_PATTERN.test(text);
}

/**
 * True when a section needs a human look: it was drafted without background
 * text and its output still contains a figure, a percentage or an amount.
 * A section with background text is not flagged here; its figures come from the
 * retrieved documents.
 */
export function needsFigureReview(text: string, sectionGrounded: boolean): boolean {
  return !sectionGrounded && containsFigure(text);
}

export type GroundingLevel = 'full' | 'partial' | 'none';

/**
 * How much of the draft had background text: every section (`full`), some
 * sections (`partial`) or none (`none`). The editor picks its warning from this,
 * so "some sections had no source" and "no section had a source" read differently.
 */
export function groundingLevel(groundedSections: Record<string, boolean>): GroundingLevel {
  const flags = Object.values(groundedSections);
  if (flags.every((grounded) => !grounded)) return 'none';
  if (flags.every((grounded) => grounded)) return 'full';
  return 'partial';
}
