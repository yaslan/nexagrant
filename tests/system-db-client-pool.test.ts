import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * NG-670: the system-scope pool must be one per process in EVERY NODE_ENV. The bug: systemDbClient()
 * stored its client only outside production, so a production process built a new PrismaClient and a
 * new pg pool on every call (every withSystemScope, every Auth.jwt membership lookup).
 *
 * NODE_ENV is flipped after the module is imported: env.ts validates production-only settings at import
 * time, and systemDbClient reads process.env.NODE_ENV at call time, which is what the bug depends on.
 */
const globals = globalThis as unknown as {
  prisma?: unknown;
  systemPool?: unknown;
  cookieConsentPool?: unknown;
  picBudgetPool?: unknown;
  lockPool?: unknown;
};

const SYSTEM_URL = 'postgresql://fabrika_system:pw@127.0.0.1:1/none';

async function loadDb() {
  vi.resetModules();
  return import('@/lib/db');
}

describe('system-scope pool, production mode (NG-670)', () => {
  afterEach(async () => {
    for (const key of ['prisma', 'systemPool', 'cookieConsentPool', 'picBudgetPool', 'lockPool'] as const) {
      const client = globals[key] as { $disconnect?: () => Promise<void> } | undefined;
      await client?.$disconnect?.();
      delete globals[key];
    }
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('returns the same client on repeated calls when NODE_ENV=production', async () => {
    vi.stubEnv('DATABASE_URL_SYSTEM', SYSTEM_URL);
    const db = await loadDb();
    vi.stubEnv('NODE_ENV', 'production');

    const first = db.systemDbClient();
    const second = db.systemDbClient();

    expect(second).toBe(first);
  });

  it('keeps the same cookie-consent, pic-budget and lock pools in production (one per process)', async () => {
    vi.stubEnv('DATABASE_URL_SYSTEM', SYSTEM_URL);
    vi.stubEnv('DATABASE_URL', 'postgresql://fabrika_app:pw@127.0.0.1:1/none');
    const db = await loadDb();
    vi.stubEnv('NODE_ENV', 'production');

    expect(db.cookieConsentClient()).toBe(db.cookieConsentClient());
    expect(db.picBudgetClient()).toBe(db.picBudgetClient());
  });

  it('keeps one main prisma client per process in production, across two module copies (NG-670)', async () => {
    // Two loads = two module copies (a page bundle and an API bundle each carry db.ts).
    vi.stubEnv('DATABASE_URL', 'postgresql://fabrika_app:pw@127.0.0.1:1/none');
    // env.ts refuses to load in production without these; values are throwaway, the test never connects.
    vi.stubEnv('EMAIL_OPTOUT_SECRET', 'x'.repeat(40));
    vi.stubEnv('TAX_ID_ENCRYPTION_KEY', 'ab'.repeat(32));
    vi.stubEnv('NODE_ENV', 'production');

    const first = (await loadDb()).prisma;
    const second = (await loadDb()).prisma;

    expect(second).toBe(first);
  });

  it('fails closed without DATABASE_URL_SYSTEM and stores nothing, so a later valid URL is used', async () => {
    vi.stubEnv('DATABASE_URL_SYSTEM', '');
    const db = await loadDb();
    vi.stubEnv('NODE_ENV', 'production');

    expect(() => db.systemDbClient()).toThrow(db.MissingSystemDatabaseUrlError);
    expect(() => db.systemDbClient()).toThrow(db.MissingSystemDatabaseUrlError);
    expect(globals.systemPool).toBeUndefined();
  });

  it('refuses a URL that logs in as another role and does not store it', async () => {
    vi.stubEnv('DATABASE_URL_SYSTEM', 'postgresql://fabrika_app:pw@127.0.0.1:1/none');
    const db = await loadDb();
    vi.stubEnv('NODE_ENV', 'production');

    expect(() => db.systemDbClient()).toThrow(/not fabrika_system/);
    expect(globals.systemPool).toBeUndefined();
  });
});
