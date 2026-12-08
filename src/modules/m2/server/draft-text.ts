/**
 * NG-466 (NG-456 Ö1, Ö3): what a concept-note draft holds.
 *
 * A section counts as drafted when it has text after trimming. Both the draft
 * action (partial result) and the save action (empty draft) use these, so the
 * two agree on what "empty" means.
 */

/** True when at least one section has non-blank text. */
export function hasDraftText(content: Record<string, string>): boolean {
  return Object.values(content).some((text) => text.trim() !== '');
}

/** Template section keys whose text is blank, in template order. */
export function missingSectionKeys(
  schema: ReadonlyArray<{ key: string }>,
  content: Record<string, string>
): string[] {
  return schema.map((section) => section.key).filter((key) => (content[key] ?? '').trim() === '');
}
