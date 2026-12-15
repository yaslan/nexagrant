import { describe, expect, it } from 'vitest';
import { oncePerWindow } from '../once-per-window';

/** NG-552 Ö-3: a report per reason at most once a window, for each key separately. */
describe('oncePerWindow', () => {
  it('the first take for a key is true; a second one inside the window is false', () => {
    const gate = oncePerWindow(60_000);
    expect(gate.take('resubscribe-request:smtp', 1_000)).toBe(true);
    expect(gate.take('resubscribe-request:smtp', 1_000)).toBe(false);
    expect(gate.take('resubscribe-request:smtp', 60_999)).toBe(false);
  });

  it('a take exactly one window later is true again', () => {
    const gate = oncePerWindow(60_000);
    expect(gate.take('k', 0)).toBe(true);
    expect(gate.take('k', 59_999)).toBe(false);
    expect(gate.take('k', 60_000)).toBe(true);
  });

  it('keys are independent: another reason is not held back by the first', () => {
    const gate = oncePerWindow(60_000);
    expect(gate.take('resubscribe-request:smtp', 0)).toBe(true);
    expect(gate.take('resubscribe-request:app_url', 0)).toBe(true);
  });

  it('a clock that goes backwards opens the gate again instead of closing it', () => {
    const gate = oncePerWindow(60_000);
    expect(gate.take('k', 10_000_000)).toBe(true);
    expect(gate.take('k', 5_000)).toBe(true);
  });

  it('uses the current time when none is given', () => {
    const gate = oncePerWindow(60_000);
    expect(gate.take('now-key')).toBe(true);
    expect(gate.take('now-key')).toBe(false);
  });
});
