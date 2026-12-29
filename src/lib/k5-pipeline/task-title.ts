/**
 * How a task title is compared: trimmed, inner spaces collapsed, Turkish lower case, so
 * `"  T-6 Plan "` matches `"t-6 plan"` and `"ÇALIŞMA"` matches `"çalışma"`.
 *
 * Pure, no imports: the server (`opportunity-tasks.ts`) and the client plan (`task-template.ts`)
 * both use this one function, so the two never disagree on what counts as the same title (NG-626).
 */
export function normalizeTaskTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLocaleLowerCase('tr-TR');
}
