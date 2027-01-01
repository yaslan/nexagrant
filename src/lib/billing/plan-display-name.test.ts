import { describe, it, expect } from 'vitest';
import { planDisplayName } from './plan-display-name';

/**
 * NG-702 (1) — the billing panel's "current plan" figure is a name, never a raw
 * plan id. TTO Edition is not in the storefront, so the name must come from the
 * catalogue when the `Plan` row does not give one.
 */
describe('planDisplayName (NG-702)', () => {
  it('prefers the published plan name', () => {
    expect(planDisplayName('Pro Plus', 'pro')).toBe('Pro Plus');
  });

  it('names a plan that is no longer sold from the catalogue, not its id', () => {
    expect(planDisplayName(null, 'tto-edition')).toBe('TTO Edition');
  });

  it('treats a blank published name as missing', () => {
    expect(planDisplayName('   ', 'tto-edition')).toBe('TTO Edition');
  });

  it('is null for an id nobody knows, so the page can say the name is unavailable', () => {
    expect(planDisplayName(null, 'no-such-plan')).toBeNull();
  });
});
