/**
 * NG-641 I3 — at most SEDIA_WALK_MAX_CONCURRENT whole-list walks run in this process; the others wait,
 * and a waiting walk gives up as soon as its request budget fires.
 */
import { describe, expect, test } from 'vitest';
import { SEDIA_WALK_MAX_CONCURRENT, acquireSediaWalkSlot, sediaWalkLoad } from '@/lib/sedia-walk-gate';

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('SEDIA walk slots (NG-641 I3)', () => {
  test('the limit is two walks at once', () => {
    expect(SEDIA_WALK_MAX_CONCURRENT).toBe(2);
  });

  test('a third walk waits for a slot and starts when one is released', async () => {
    const a = (await acquireSediaWalkSlot(new AbortController().signal))!;
    const b = (await acquireSediaWalkSlot(new AbortController().signal))!;
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();

    let thirdGranted = false;
    const third = acquireSediaWalkSlot(new AbortController().signal).then((slot) => {
      thirdGranted = true;
      return slot;
    });
    await tick();
    expect(thirdGranted).toBe(false);
    expect(sediaWalkLoad().waiting).toBe(1);

    a.release();
    const c = await third;
    expect(thirdGranted).toBe(true);
    expect(c).not.toBeNull();
    expect(sediaWalkLoad().running).toBe(2);

    b.release();
    c!.release();
    expect(sediaWalkLoad()).toEqual({ running: 0, waiting: 0 });
  });

  test('a walk whose budget fires while it waits gives up with null and leaves the queue', async () => {
    const holdA = (await acquireSediaWalkSlot(new AbortController().signal))!;
    const holdB = (await acquireSediaWalkSlot(new AbortController().signal))!;

    const budget = new AbortController();
    const waiting = acquireSediaWalkSlot(budget.signal);
    await tick();
    expect(sediaWalkLoad().waiting).toBe(1);

    budget.abort(new DOMException('budget', 'TimeoutError'));
    expect(await waiting).toBeNull();
    expect(sediaWalkLoad().waiting).toBe(0);

    holdA.release();
    holdB.release();
    expect(sediaWalkLoad()).toEqual({ running: 0, waiting: 0 });
  });

  test('a signal that is already aborted gets no slot at all', async () => {
    const budget = new AbortController();
    budget.abort();
    expect(await acquireSediaWalkSlot(budget.signal)).toBeNull();
    expect(sediaWalkLoad()).toEqual({ running: 0, waiting: 0 });
  });

  test('releasing twice gives back one slot only', async () => {
    const slot = (await acquireSediaWalkSlot(new AbortController().signal))!;
    slot.release();
    slot.release();
    expect(sediaWalkLoad().running).toBe(0);
  });
});
