import type { Prisma, PrismaClient } from '@prisma/client';
import { createDbClient } from '@/lib/db';
import { env } from '@/lib/env';

/**
 * TEST-ONLY. Never import this from src/ (product code must not hold the owner login).
 *
 * NG-529 / ADR-0013 A: e2e fixtures (seed rows, reset rows, the NgPlanPrice amount, the
 * NotificationPreference rename) are preparation and cleanup, not product behaviour. Since ADR-0013
 * A, withSystemScope logs in as fabrika_system, which may not delete AuditEvent, update NgPlanPrice
 * or run DDL. Those fixture writes therefore go through this client instead. It logs in as the
 * schema owner from DATABASE_URL (the login the e2e server and the local superuser already use).
 *
 * The product's assertions (reads of what the app wrote) stay on withSystemScope, so the app path
 * under test is unchanged. The guard below refuses the fabrika_system login, so this helper cannot
 * be used to widen that role.
 */

let cached: PrismaClient | undefined;

export function ownerDb(): PrismaClient {
  if (cached) return cached;
  const url = env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set; e2e fixtures need the schema owner login.');
  const user = decodeURIComponent(new URL(url).username);
  if (user === 'fabrika_system') {
    throw new Error('DATABASE_URL must not log in as fabrika_system (test owner helper, NG-529).');
  }
  cached = createDbClient(url, { application_name: 'fabrika-e2e-owner-fixtures' });
  return cached;
}

/** Runs fixture writes in one transaction on the owner client. Returns what `fn` returns. */
export function ownerTx<T>(fn: (tx: Prisma.TransactionClient) => T | PromiseLike<T>): Promise<T> {
  return ownerDb().$transaction(async (tx) => fn(tx));
}
