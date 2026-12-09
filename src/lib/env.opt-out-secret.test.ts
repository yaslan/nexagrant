import { describe, expect, it } from 'vitest';
import { emailOptOutSecretMissing, envSchema } from './env';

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

/**
 * NG-502 F-2 (review fix2): the helper test above does not prove the SCHEMA refuses. This runs
 * the real envSchema.safeParse with NODE_ENV=production, EMAIL_OPTOUT_SECRET blank and NEXT_PHASE
 * unset (superRefine reads process.env.NEXT_PHASE, so it is removed for the call and restored after).
 * The refusal must name EMAIL_OPTOUT_SECRET as its path. Removing the superRefine hook turns this red.
 */
describe('envSchema refuses a production boot without EMAIL_OPTOUT_SECRET (NG-502 F-2)', () => {
  it('safeParse fails on the EMAIL_OPTOUT_SECRET path when NEXT_PHASE is unset', () => {
    const savedPhase = process.env.NEXT_PHASE;
    delete process.env.NEXT_PHASE;
    try {
      const result = envSchema.safeParse({ ...process.env, NODE_ENV: 'production', EMAIL_OPTOUT_SECRET: '' });
      expect(result.success).toBe(false);
      const paths = result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
      expect(paths).toContain('EMAIL_OPTOUT_SECRET');
    } finally {
      if (savedPhase === undefined) delete process.env.NEXT_PHASE;
      else process.env.NEXT_PHASE = savedPhase;
    }
  });
});
