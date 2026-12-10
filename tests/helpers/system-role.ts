import { existsSync, readFileSync } from 'node:fs';
import type { PrismaClient } from '@prisma/client';
import { createDbClient } from '@/lib/db';

/**
 * ADR-0013 (K-591685 = A): the client a live test uses to open a SEALED system scope.
 *
 * enter_system_scope is granted to fabrika_system alone (prisma/rls.sql), so the app-role client
 * (DATABASE_URL_RLS_TEST) can no longer seal: withSystemScopeOn on it fails with 42501. Tests that
 * exercise a sealed purpose take this client instead; it is the same connection withSystemScope
 * uses in production. Reads DATABASE_URL_SYSTEM from the environment, or from .env as a fallback.
 * Returns undefined when neither is set (the calling suite skips, see its own guard).
 */

let cached: PrismaClient | undefined;

function readDotenv(key: string): string | undefined {
  if (!existsSync('.env')) return undefined;
  for (const line of readFileSync('.env', 'utf8').split('\n')) {
    const t = line.trim();
    const i = t.indexOf('=');
    if (i > 0 && t.slice(0, i) === key) return t.slice(i + 1).replace(/^["']|["']$/g, '') || undefined;
  }
  return undefined;
}

export function systemRlsUrl(): string | undefined {
  return process.env.DATABASE_URL_SYSTEM ?? readDotenv('DATABASE_URL_SYSTEM');
}

/** The fabrika_system client, or throws if the suite did not guard on {@link systemRlsUrl}. */
export function systemRls(): PrismaClient {
  if (cached) return cached;
  const url = systemRlsUrl();
  if (!url) throw new Error('DATABASE_URL_SYSTEM is not set; run pnpm db:rls-role (ADR-0013).');
  cached = createDbClient(url, { application_name: 'fabrika-system-test' });
  return cached;
}
