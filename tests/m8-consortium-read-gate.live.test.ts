import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

/**
 * NG-559 (REVIEW-NG555-crw5 Ö-6 + Ö-5) — the M8 read gate on `getConflicts`, against the real
 * module chain: Postgres (fabrika_app, NOBYPASSRLS), a real `ModuleState` row, a real plan
 * (Subscription on the pro plan, which grants M8), and the real `checkModuleAccess` →
 * `decideModuleAccess` path. Only the session boundary (`auth()`) is replaced, because the
 * tests have no browser cookie.
 *
 * Before the fix `getConflicts` read conflict data with no module check, so a tenant with M8
 * switched off got the answer. No other live test here stubs `assertModuleWrite` for this path.
 *
 * `.live`: needs the docker-compose Postgres and `pnpm db:rls-role`. Locally a missing database
 * skips the file; in CI it fails (tests/helpers/live-db-role.ts).
 */
const { rlsUrl: RLS_URL, ownerUrl: OWNER_URL } = await vi.hoisted(async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const path = resolve(process.cwd(), '.env');
  const read = (key: string): string | undefined => {
    if (!existsSync(path)) return undefined;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const t = line.trim();
      const i = t.indexOf('=');
      if (i > 0 && t.slice(0, i) === key) return t.slice(i + 1).replace(/^["']|["']$/g, '') || undefined;
    }
    return undefined;
  };
  const ownerUrl = process.env.DATABASE_URL ?? read('DATABASE_URL');
  const rlsUrl = process.env.DATABASE_URL_RLS_TEST ?? read('DATABASE_URL_RLS_TEST');
  if (rlsUrl) process.env.DATABASE_URL = rlsUrl;
  return { rlsUrl, ownerUrl };
});

/** The session boundary only: the tenant and role of the request under test. */
const session = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
vi.mock('@/lib/auth', () => ({ auth: async () => session.current }));

import { createDbClient, prisma } from '@/lib/db';
import { ModuleAccessError } from '@/lib/modules/access-error';
import { getConflicts } from '@/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/actions';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

const SUITE = 'm8 consortium read gate live';
const admin = createDbClient(OWNER_URL ?? 'postgresql://localhost:5432/unset');
const HAS_DB =
  requireRlsTestUrl(RLS_URL, SUITE) !== undefined &&
  Boolean(OWNER_URL) &&
  (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));
if (RLS_URL && !OWNER_URL) skipOrFailInCi(SUITE, 'DATABASE_URL (owner connection) is not set', 'Provide DATABASE_URL for the fixture/owner connection.');
else if (RLS_URL && !HAS_DB) skipOrFailInCi(SUITE, 'Postgres is unreachable');
if (HAS_DB) await assertRlsSubjectRole(prisma, SUITE);

const RUN = Math.random().toString(36).slice(2, 10);
/** M8 ModuleState per fixture tenant; `none` has no row at all (= OFF). All are on the pro plan, which grants M8. */
const STATES = { none: null, off: 'OFF', on: 'ON' } as const;
type Key = keyof typeof STATES;
const T = {} as Record<Key, string>;

function asMember(key: Key) {
  session.current = {
    user: { id: `ng559-user-${key}-${RUN}` },
    tenantId: T[key],
    role: 'MEMBER',
    workspaceIds: [],
    isPlatformAdmin: false,
  };
}

describe.skipIf(!HAS_DB)('M8 read gate on getConflicts (NG-559 / Ö-6, Ö-5)', () => {
  beforeAll(async () => {
    for (const key of Object.keys(STATES) as Key[]) {
      const t = await admin.tenant.create({
        data: { name: `ng559-m8-${key}-${RUN}`, slug: `ng559-m8-${key}-${RUN}`, country: 'TR', orgType: 'SME', kind: 'ORGANIZATION' },
      });
      T[key] = t.id;
      await admin.subscription.create({ data: { tenantId: t.id, planId: 'pro', status: 'ACTIVE' } });
      const status = STATES[key];
      if (status) await admin.moduleState.create({ data: { tenantId: t.id, moduleId: 'M8', status, changedBy: 'ng559 test' } });
    }
  });

  afterAll(async () => {
    await admin.tenant.deleteMany({ where: { slug: { endsWith: `-${RUN}` } } });
    session.current = null;
    await admin.$disconnect();
    await prisma.$disconnect();
  });

  test.each(['none', 'off'] as const)('M8 %s: refused as MODULE_OFF before any conflict is read', async (key) => {
    asMember(key);
    const err = await getConflicts(`opp-ng559-${RUN}`).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ModuleAccessError);
    expect((err as ModuleAccessError).moduleId).toBe('M8');
    expect((err as ModuleAccessError).reason).toBe('MODULE_OFF');
  });

  test('M8 ON: the same read passes the gate and answers', async () => {
    asMember('on');
    await expect(getConflicts(`opp-ng559-${RUN}`)).resolves.toEqual([]);
  });
});
