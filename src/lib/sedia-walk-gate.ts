/**
 * How many whole-list SEDIA walks may run at once in this process (NG-641 I3). Each walk reads its
 * pages a few at a time, so without this limit N visitors with N different filters meant N walks
 * against SEDIA at once. A walk waiting for a slot spends the same request budget as the walk itself:
 * the wait ends when the budget's signal fires.
 */
export const SEDIA_WALK_MAX_CONCURRENT = 2;

let running = 0;
const waiting: Array<() => void> = [];

/**
 * Takes one walk slot, or returns null when `signal` fires before a slot is free. The returned
 * `release` gives the slot back; calling it twice is harmless.
 */
export function acquireSediaWalkSlot(signal: AbortSignal): Promise<{ release: () => void } | null> {
  if (signal.aborted) return Promise.resolve(null);

  const grantSlot = (): { release: () => void } => {
    running++;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        running--;
        waiting.shift()?.();
      },
    };
  };

  if (running < SEDIA_WALK_MAX_CONCURRENT) return Promise.resolve(grantSlot());

  return new Promise((resolve) => {
    const onAbort = () => {
      const index = waiting.indexOf(wake);
      if (index >= 0) waiting.splice(index, 1);
      resolve(null);
    };
    const wake = () => {
      signal.removeEventListener('abort', onAbort);
      resolve(grantSlot());
    };
    waiting.push(wake);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Walks running or waiting right now; tests read it, the route does not. */
export function sediaWalkLoad(): { running: number; waiting: number } {
  return { running, waiting: waiting.length };
}
