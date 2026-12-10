/**
 * NG-126 — recognises a refusal from the `identity_write_guard` trigger
 * (prisma/rls.sql). That trigger raises SQLSTATE 42501 (insufficient_privilege)
 * when a "User" or "Account" write arrives outside a sealed system scope.
 *
 * Prisma may surface the Postgres code on `code` or `meta.code`, depending on
 * the path, so both are checked; the trigger's own message is the fallback.
 * Pure on purpose: auth.ts calls it from its adapter catch block, and a unit
 * test pins the three shapes without a database.
 */
export const IDENTITY_GUARD_SQLSTATE = '42501';
export const IDENTITY_GUARD_MESSAGE = 'identity tables are written only inside a sealed system scope';

export function isIdentityGuardRefusal(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; meta?: { code?: unknown }; message?: unknown };
  if (e.code === IDENTITY_GUARD_SQLSTATE) return true;
  if (e.meta && typeof e.meta === 'object' && e.meta.code === IDENTITY_GUARD_SQLSTATE) return true;
  return typeof e.message === 'string' && e.message.includes(IDENTITY_GUARD_MESSAGE);
}
