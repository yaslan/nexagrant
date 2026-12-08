/**
 * Hands the event loop back to the callbacks already queued (NG-197). Kept in its own module so
 * the M18 event-loop test can wrap it and count the real hand-backs at the duplicate review's
 * `await` sites (NG-412a B1), without a test-only parameter on `findCandidatePairs`.
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}
