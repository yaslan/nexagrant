/**
 * Process-local gate: `take(key)` is true at most once per `windowMs` for the same key. Used where a
 * request would otherwise repeat the same report (NG-552 Ö-3: a mail-not-configured alert on every
 * public request). A clock that goes backwards opens the gate again instead of closing it for good.
 */
export function oncePerWindow(windowMs: number) {
  const lastTakenAt = new Map<string, number>();
  return {
    take(key: string, now: number = Date.now()): boolean {
      const previous = lastTakenAt.get(key);
      if (previous !== undefined && now >= previous && now - previous < windowMs) return false;
      lastTakenAt.set(key, now);
      return true;
    },
  };
}
