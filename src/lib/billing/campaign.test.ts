import { describe, expect, test } from 'vitest';

import { DISCOUNT_TIERS, NO_DISCOUNT_TIER } from './catalog';
import { hasCampaign } from './campaign';

describe('hasCampaign (NG-662)', () => {
  test('the NONE tier at 0% is not a campaign', () => {
    expect(hasCampaign(NO_DISCOUNT_TIER)).toBe(false);
  });

  test('a tier with no discount is not a campaign, even under another code', () => {
    expect(hasCampaign({ code: 'ILK5', percentOff: 0 })).toBe(false);
  });

  test('the NONE code is not a campaign even if a percentage were attached to it', () => {
    // Guards the code check on its own: with percentOff > 0 only `tier.code !== NONE` says no.
    expect(hasCampaign({ code: 'NONE', percentOff: 20 })).toBe(false);
  });

  test('missing tier is not a campaign', () => {
    expect(hasCampaign(undefined)).toBe(false);
    expect(hasCampaign(null)).toBe(false);
  });

  test('every catalogued campaign tier is a campaign', () => {
    for (const tier of DISCOUNT_TIERS) {
      expect(hasCampaign(tier)).toBe(true);
    }
  });
});
