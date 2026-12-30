/**
 * NG-663 (ABA). A check that reads a shared catalogue before and after an action, and compares the action's
 * result with those two reads, is blind to a change that is put back inside the window: another suite inserts
 * an OPEN topic, the action sees it, and the suite deletes it again. Before and after then agree (27, 27) while
 * the action saw 28, and a total of 28 fails with "expected 28 to be 27" or passes by chance.
 *
 * So a trial is accepted only when all three agree: the snapshot before, the action's result, and the snapshot
 * after. A change that is not put back keeps the triple unequal and the trial is taken again. A wrong result on a
 * stable catalogue disagrees on every trial, and the caller fails with the triples listed.
 */

export interface Triple<S, T> {
  before: S;
  during: T;
  after: S;
}

export type StableAroundResult<S, T> = { ok: true; value: Triple<S, T>; attempt: number } | { ok: false; triples: Triple<S, T>[] };

function summarize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.length} rows]`;
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** Up to `attempts` trials of: snapshot, action, snapshot. Returns the first trial whose three values agree, or every trial. */
export async function stableAround<S, T>(opts: {
  attempts: number;
  snapshot: () => Promise<S>;
  during: (attempt: number) => Promise<T>;
  agree: (triple: Triple<S, T>) => boolean;
  /** Called for every trial that is not accepted, with its attempt number (for a log line; it does not decide). */
  rejected?: (triple: Triple<S, T>, attempt: number) => void;
}): Promise<StableAroundResult<S, T>> {
  const triples: Triple<S, T>[] = [];
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    const before = await opts.snapshot();
    const during = await opts.during(attempt);
    const after = await opts.snapshot();
    const triple = { before, during, after };
    if (opts.agree(triple)) return { ok: true, value: triple, attempt };
    opts.rejected?.(triple, attempt);
    triples.push(triple);
  }
  return { ok: false, triples };
}

/** The triples of a failed run, one line each, for the assertion message. */
export function describeTriples<S, T>(triples: Triple<S, T>[]): string {
  return triples.map((t, i) => `  trial ${i + 1}: before=${summarize(t.before)} during=${summarize(t.during)} after=${summarize(t.after)}`).join('\n');
}
