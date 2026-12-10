import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { IDENTITY_GUARD_MESSAGE, IDENTITY_GUARD_SQLSTATE, isIdentityGuardRefusal } from './identity-guard';

const RLS_SQL = readFileSync(join(process.cwd(), 'prisma', 'rls.sql'), 'utf8');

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

describe('identity guard: TS and SQL agree (NG-126 O-2)', () => {
  it('the TS message constant is the exact text the trigger raises', () => {
    expect(RLS_SQL).toContain(IDENTITY_GUARD_MESSAGE);
  });

  it('the trigger raises insufficient_privilege, which is the SQLSTATE the TS side matches', () => {
    expect(IDENTITY_GUARD_SQLSTATE).toBe('42501');
    expect(RLS_SQL).toMatch(/RAISE EXCEPTION[\s\S]*?ERRCODE = 'insufficient_privilege'/);
  });
});
