import { describe, expect, it } from 'vitest';
import { isIdentityGuardRefusal } from './identity-guard';

describe('isIdentityGuardRefusal (NG-126 O-2)', () => {
  it('recognises a SQLSTATE 42501 on the error code', () => {
    expect(isIdentityGuardRefusal({ code: '42501' })).toBe(true);
  });

  it('recognises a SQLSTATE 42501 nested under meta.code (Prisma raw path)', () => {
    expect(isIdentityGuardRefusal({ code: 'P2010', meta: { code: '42501' } })).toBe(true);
  });

  it('recognises the guard message when no code survives', () => {
    expect(
      isIdentityGuardRefusal(
        new Error('INSERT on "Account" refused: identity tables are written only inside a sealed system scope (NG-126)')
      )
    ).toBe(true);
  });

  it('does not treat other database errors as a guard refusal', () => {
    expect(isIdentityGuardRefusal({ code: 'P2002' })).toBe(false);
    expect(isIdentityGuardRefusal({ code: '23505', meta: { code: '23505' } })).toBe(false);
    expect(isIdentityGuardRefusal(new Error('connection refused'))).toBe(false);
  });

  it('is false for non-object throws', () => {
    expect(isIdentityGuardRefusal(null)).toBe(false);
    expect(isIdentityGuardRefusal(undefined)).toBe(false);
    expect(isIdentityGuardRefusal('42501')).toBe(false);
  });
});
