import { describe, expect, it } from 'vitest';
import { emailOptOutSecretMissing } from './env';

/**
 * NG-502 Ö-3: EMAIL_OPTOUT_SECRET is required in production. The schema calls
 * emailOptOutSecretMissing at startup; a production process without the key stops there.
 * The AUTH_SECRET fallback stays a development and test convenience.
 */
const KEY = 'a-real-opt-out-secret-of-thirty-two-plus-chars';

describe('emailOptOutSecretMissing (NG-502 Ö-3)', () => {
  it('production without EMAIL_OPTOUT_SECRET is refused', () => {
    expect(emailOptOutSecretMissing({ NODE_ENV: 'production' })).toBe(true);
  });

  it('production with a blank EMAIL_OPTOUT_SECRET is refused', () => {
    expect(emailOptOutSecretMissing({ NODE_ENV: 'production', EMAIL_OPTOUT_SECRET: '   ' })).toBe(true);
  });

  it('production with the key set is accepted', () => {
    expect(emailOptOutSecretMissing({ NODE_ENV: 'production', EMAIL_OPTOUT_SECRET: KEY })).toBe(false);
  });

  it('the next build (phase-production-build) is not refused: it runs before any runtime secret exists', () => {
    expect(emailOptOutSecretMissing({ NODE_ENV: 'production', NEXT_PHASE: 'phase-production-build' })).toBe(false);
  });

  it('development and test may run without the key (AUTH_SECRET fallback)', () => {
    expect(emailOptOutSecretMissing({ NODE_ENV: 'development' })).toBe(false);
    expect(emailOptOutSecretMissing({ NODE_ENV: 'test' })).toBe(false);
    expect(emailOptOutSecretMissing({})).toBe(false);
  });
});
