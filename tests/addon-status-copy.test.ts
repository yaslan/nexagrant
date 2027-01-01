import { describe, expect, it } from 'vitest';

import enMessages from '../messages/en.json';
import trMessages from '../messages/tr.json';
import type { AddonStatus } from '../src/lib/billing/addon-status';

/**
 * NG-681. Every add-on status the M18 card can show, and every date sentence it uses, must have
 * a Turkish and an English text. `i18n:check` compares the two message files with each other; it
 * does not see which keys the code reads, so a missing status key passed it. This test pins them.
 */

/** Typed as a full record: adding a status to `AddonStatus` fails typecheck until it is listed here. */
const STATUSES: Record<AddonStatus, true> = {
  notForSale: true,
  purchasable: true,
  active: true,
  ending: true,
  suspended: true,
  cancelled: true,
};

/** Badge the card shows for `ending` once the end date has passed (chosen in the client, not a status). */
const BADGE_VARIANTS = ['endingPast'] as const;

/** Date sentences; each takes the `{date}` placeholder. */
const DATE_SENTENCES = ['addonEndsAt', 'addonEndsOn', 'addonEndsPast'] as const;

describe.each([
  ['tr', trMessages],
  ['en', enMessages],
] as const)('add-on status copy (%s)', (_locale, messages) => {
  const block = messages.settings.modules as Record<string, unknown>;
  const badges = block.addonStatus as Record<string, unknown>;

  it('has a non-empty badge text for every status and every badge variant', () => {
    for (const key of [...Object.keys(STATUSES), ...BADGE_VARIANTS]) {
      expect(typeof badges[key], `addonStatus.${key}`).toBe('string');
      expect((badges[key] as string).trim().length, `addonStatus.${key}`).toBeGreaterThan(0);
    }
  });

  it('has a date sentence with the {date} placeholder for each date key', () => {
    for (const key of DATE_SENTENCES) {
      const text = block[key];
      expect(typeof text, key).toBe('string');
      expect(text as string, key).toContain('{date}');
    }
  });

  it('never says "will end" for a date that has already passed', () => {
    // The past-date key is shown while access is still open: it must not promise an end.
    const past = block.addonEndsPast as string;
    expect(past, 'addonEndsPast').not.toMatch(/sona erecek|will end|ends on|ended on/i);
  });

  it('says the end is still ahead for a future end date', () => {
    const future = block.addonEndsOn as string;
    expect(future, 'addonEndsOn').toMatch(/sona erecek|Ends on/);
  });
});
