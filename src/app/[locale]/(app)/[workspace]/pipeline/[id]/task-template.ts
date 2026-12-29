/**
 * NG-626 — the T-6 plan template on an opportunity's Görevler tab.
 *
 * The template is three steps (T-6, T-5, T-4). A click turns each step that is not yet on the
 * card into a real `OpportunityTask` through the existing create action. Pure: no I/O, and its only
 * import is the pure title normalizer, so the same plan runs in the client and in the unit tests.
 */

import { normalizeTaskTitle } from '@/lib/k5-pipeline/task-title';

export const TASK_TEMPLATE_STEP_IDS = ['t6', 't5', 't4'] as const;
export type TaskTemplateStepId = (typeof TASK_TEMPLATE_STEP_IDS)[number];

/**
 * The titles each step counts as already present: its text in every catalog language. A step is
 * present when any of these matches a task on the card, so switching the UI language does not
 * open the same step twice.
 */
export type TemplateTitles = Record<TaskTemplateStepId, readonly string[]>;

export interface TemplatePlan {
  /** Steps with no matching task yet, in template order, with the title to create (UI language). */
  toCreate: { id: TaskTemplateStepId; title: string }[];
  /** Steps already on the card. */
  present: TaskTemplateStepId[];
}

/**
 * The catalog text of a step's title that `title` matches (same normalization as the duplicate
 * check), or `null` when it matches none. The server stores this catalog text, never the browser's
 * spelling (NG-626 Ö-5), and refuses a `null` as a stale or foreign title (B-1).
 */
export function resolveTemplateTitle(knownTitles: readonly string[], title: string): string | null {
  const wanted = normalizeTaskTitle(title);
  if (wanted === '') return null;
  return knownTitles.find((known) => normalizeTaskTitle(known) === wanted) ?? null;
}

/** Each failure reason once, in the order it first happened: two steps refused for one reason show it once (NG-626 Ö-1). */
export function distinctReasons<T>(reasons: readonly T[]): T[] {
  return [...new Set(reasons)];
}

/**
 * The known titles of every step, read from each message catalog (`Pipeline.detail.tasksTab.template.steps`).
 * A catalog without the key contributes nothing; a step with no title in any catalog is an error
 * in the catalog, so it fails loudly here instead of silently never matching.
 */
export function titlesFromCatalogs(catalogs: readonly unknown[]): TemplateTitles {
  const out = {} as Record<TaskTemplateStepId, string[]>;
  for (const id of TASK_TEMPLATE_STEP_IDS) {
    const titles = new Set<string>();
    for (const catalog of catalogs) {
      const title = stepTitleIn(catalog, id);
      if (title) titles.add(title);
    }
    if (titles.size === 0) throw new Error(`task template step ${id} has no title in any catalog`);
    out[id] = [...titles];
  }
  return out;
}

function stepTitleIn(catalog: unknown, id: TaskTemplateStepId): string | null {
  let node: unknown = catalog;
  for (const key of ['Pipeline', 'detail', 'tasksTab', 'template', 'steps', id]) {
    if (typeof node !== 'object' || node === null || !(key in node)) return null;
    node = (node as Record<string, unknown>)[key];
  }
  return typeof node === 'string' && node.trim() !== '' ? node : null;
}

export function planTemplateTasks(input: {
  /** Title of each step in the current UI language (what a new task is created with). */
  currentTitles: Record<TaskTemplateStepId, string>;
  /** Every title each step is known by (all catalog languages). */
  knownTitles: TemplateTitles;
  /** Titles of the tasks already on the card. */
  existingTitles: readonly string[];
}): TemplatePlan {
  const existing = new Set(input.existingTitles.map(normalizeTaskTitle));
  const toCreate: TemplatePlan['toCreate'] = [];
  const present: TaskTemplateStepId[] = [];
  for (const id of TASK_TEMPLATE_STEP_IDS) {
    const found = input.knownTitles[id].some((title) => existing.has(normalizeTaskTitle(title)));
    if (found) present.push(id);
    else toCreate.push({ id, title: input.currentTitles[id] });
  }
  return { toCreate, present };
}
