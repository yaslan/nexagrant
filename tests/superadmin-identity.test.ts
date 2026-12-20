import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { envSchema } from '@/lib/env';
import {
  readSuperadminIdentity,
  SuperadminIdentityInvalidError,
  SuperadminIdentityMissingError,
} from '@/lib/superadmin-identity';

/** Script source without comments, so examples in comments never count as code. */
function codeOf(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
}

/**
 * NG-594. `scripts/create-superadmin.ts` must take the platform superadmin's address and name from
 * the environment only. These tests pin that: the value comes from the injected source, a missing
 * value stops with an error naming the key, and no e-mail address is left in the script's source.
 */
describe('readSuperadminIdentity (NG-594)', () => {
  it('returns the e-mail and name from the environment source', () => {
    const identity = readSuperadminIdentity({
      SUPERADMIN_EMAIL: 'ops@example.test',
      SUPERADMIN_NAME: 'Ops Lead',
    });
    expect(identity).toEqual({ email: 'ops@example.test', name: 'Ops Lead' });
  });

  it('trims surrounding whitespace before use', () => {
    const identity = readSuperadminIdentity({
      SUPERADMIN_EMAIL: '  ops@example.test ',
      SUPERADMIN_NAME: ' Ops Lead ',
    });
    expect(identity).toEqual({ email: 'ops@example.test', name: 'Ops Lead' });
  });

  it('throws and names both keys when neither is set', () => {
    let caught: unknown;
    try {
      readSuperadminIdentity({});
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SuperadminIdentityMissingError);
    const error = caught as SuperadminIdentityMissingError;
    expect(error.missing).toEqual(['SUPERADMIN_EMAIL', 'SUPERADMIN_NAME']);
    expect(error.message).toContain('SUPERADMIN_EMAIL');
    expect(error.message).toContain('SUPERADMIN_NAME');
  });

  it('treats a blank value as missing and names only that key', () => {
    expect(() => readSuperadminIdentity({ SUPERADMIN_EMAIL: '   ', SUPERADMIN_NAME: 'Ops Lead' })).toThrow(
      SuperadminIdentityMissingError
    );
    try {
      readSuperadminIdentity({ SUPERADMIN_EMAIL: 'ops@example.test' });
      expect.unreachable('a missing SUPERADMIN_NAME must throw');
    } catch (err) {
      expect((err as SuperadminIdentityMissingError).missing).toEqual(['SUPERADMIN_NAME']);
    }
  });

  it('has no default address: an empty source never yields an identity', () => {
    expect(() => readSuperadminIdentity({ SUPERADMIN_EMAIL: '', SUPERADMIN_NAME: '' })).toThrow(
      SuperadminIdentityMissingError
    );
  });

  it('env schema accepts a malformed SUPERADMIN_EMAIL, so the app still boots (format is checked by the script)', () => {
    expect(envSchema.shape.SUPERADMIN_EMAIL.safeParse('bozuk-adres').success).toBe(true);
  });

  it('rejects a malformed e-mail and names the key', () => {
    let caught: unknown;
    try {
      readSuperadminIdentity({ SUPERADMIN_EMAIL: 'bozuk-adres', SUPERADMIN_NAME: 'Ops Lead' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SuperadminIdentityInvalidError);
    expect((caught as SuperadminIdentityInvalidError).key).toBe('SUPERADMIN_EMAIL');
    expect((caught as Error).message).toContain('SUPERADMIN_EMAIL');
  });
});

describe('create-superadmin.ts has no hardcoded identity (NG-594)', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'scripts', 'create-superadmin.ts'), 'utf8');

  it('contains no e-mail address literal', () => {
    expect(source).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  });

  it('assigns no string literal to name or email (a fixed name would pass the other checks)', () => {
    // Covers the assignment form (name = '...') and the object-field form, both in the
    // createIdentityUserIn(tx, {...}) call and in the isPlatformAdmin promote update.
    expect(codeOf(source)).not.toMatch(/\b(name|email)\s*=\s*['"`]/);
    expect(codeOf(source)).not.toMatch(
      /(createIdentityUserIn\(tx,\s*\{[^}]*|isPlatformAdmin:\s*true,\s*)\b(name|email)\s*:\s*['"`]/
    );
  });

  it('passes name and email as shorthand fields to the create and the promote update', () => {
    expect(codeOf(source)).toMatch(/createIdentityUserIn\(tx,\s*\{\s*email,\s*name,/);
    expect(codeOf(source)).toMatch(/isPlatformAdmin:\s*true,\s*name,/);
  });

  it('reads the identity through readSuperadminIdentity, not process.env', () => {
    expect(source).toContain('readSuperadminIdentity()');
    expect(source).not.toContain('process.env');
  });
});
