import { describe, expect, test } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { isCi } from './helpers/live-db-role';

/**
 * ADR-0013 (K-591685 = A) — the injection model for the system-scope boundary.
 *
 * NG-126 left one door open: `fabrika_app` could CALL enter_system_scope(), so a process
 * that runs SQL as the app role (an injection) could seal a scope and write "User" /
 * "Account". The fix is a second role, `fabrika_system`, that alone may seal; this file
 * plays the attacker with raw SQL over the app connection and checks each door is shut.
 *
 * Each case runs in its own transaction and is rolled back. The statements that must be
 * refused are `UPDATE "User" … WHERE false`: identity_write_guard is a statement trigger,
 * so it fires (and refuses) with zero rows touched and no fixture is needed.
 *
 * Needs DATABASE_URL_RLS_TEST (fabrika_app) and DATABASE_URL_SYSTEM (fabrika_system) from
 * .env. Locally a missing variable skips the file; under CI a missing variable fails it.
 */

function readDotenv(key: string): string | undefined {
  if (!existsSync('.env')) return undefined;
  for (const line of readFileSync('.env', 'utf8').split('\n')) {
    const t = line.trim();
    const i = t.indexOf('=');
    if (i > 0 && t.slice(0, i) === key) return t.slice(i + 1).replace(/^["']|["']$/g, '') || undefined;
  }
  return undefined;
}

const appUrl = process.env.DATABASE_URL_RLS_TEST ?? readDotenv('DATABASE_URL_RLS_TEST');
const systemUrl = process.env.DATABASE_URL_SYSTEM ?? readDotenv('DATABASE_URL_SYSTEM');

if ((!appUrl || !systemUrl) && isCi()) {
  throw new Error('system-role-injection: DATABASE_URL_RLS_TEST and DATABASE_URL_SYSTEM are both required in CI (ADR-0013).');
}

const runSuite = appUrl && systemUrl ? describe : describe.skip;

/** Runs `fn` on a fresh connection; the connection is closed afterwards. */
async function as<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** Refused by identity_write_guard (prisma/rls.sql). */
const GUARD_REFUSAL = /identity tables are written only inside a sealed system scope/;

runSuite('ADR-0013 system role: injection model (identity tables)', () => {
  test('app role cannot call enter_system_scope (permission denied)', async () => {
    await as(appUrl!, async (c) => {
      await expect(c.query(`SELECT enter_system_scope('subject-scoped')`)).rejects.toMatchObject({ code: '42501' });
    });
  });

  test('app role cannot SET ROLE into fabrika_system', async () => {
    await as(appUrl!, async (c) => {
      await expect(c.query('SET ROLE fabrika_system')).rejects.toMatchObject({ code: '42501' });
    });
  });

  test('app role with a forged flag and purpose, no seal: identity write refused', async () => {
    await as(appUrl!, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `SELECT set_config('app.system_scope', 'on', true),
                  set_config('app.system_scope_purpose', 'subject-scoped', true)`
        );
        await expect(c.query(`UPDATE "User" SET "name" = "name" WHERE false`)).rejects.toThrow(GUARD_REFUSAL);
      } finally {
        await c.query('ROLLBACK');
      }
    });
  });

  test('app role with a forged seal token: identity write refused', async () => {
    await as(appUrl!, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `SELECT set_config('app.system_scope', 'on', true),
                  set_config('app.system_scope_purpose', 'subject-scoped', true),
                  set_config('app.system_scope_token', 'forged', true)`
        );
        await expect(c.query(`UPDATE "Account" SET "userId" = "userId" WHERE false`)).rejects.toThrow(GUARD_REFUSAL);
      } finally {
        await c.query('ROLLBACK');
      }
    });
  });

  test('system role CAN seal subject-scoped and pass the identity guard (positive control)', async () => {
    await as(systemUrl!, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(`SELECT enter_system_scope('subject-scoped')`);
        await expect(c.query(`UPDATE "User" SET "name" = "name" WHERE false`)).resolves.toBeDefined();
      } finally {
        await c.query('ROLLBACK');
      }
    });
  });

  test('system role with a forged flag and no seal: identity write still refused', async () => {
    await as(systemUrl!, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `SELECT set_config('app.system_scope', 'on', true),
                  set_config('app.system_scope_purpose', 'subject-scoped', true)`
        );
        await expect(c.query(`UPDATE "User" SET "name" = "name" WHERE false`)).rejects.toThrow(GUARD_REFUSAL);
      } finally {
        await c.query('ROLLBACK');
      }
    });
  });
});
