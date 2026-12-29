/**
 * How a task title is compared: trimmed, inner spaces collapsed, Unicode NFC, then the four
 * dotted/dotless i letters (`İ`, `I`, `ı`, `i`) folded to `i`, then lower case. So `"  T-6 Plan "`
 * matches `"t-6 plan"`, `"ÇALIŞMA"` matches `"çalışma"`, and `"IDENTIFY"` matches `"identify"` in any
 * UI locale (NG-626 R-2: no locale-dependent folding, so the comparison does not change with the
 * browser's language). Comparison only: the stored title is always the catalog text.
 *
 * Pure, no imports: the server (`opportunity-tasks.ts`) and the client plan (`task-template.ts`)
 * both use this one function, so the two never disagree on what counts as the same title (NG-626).
 */
export function normalizeTaskTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').normalize('NFC').replace(/[İIıi]/g, 'i').toLowerCase();
}
