import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-700 — `createOpportunity` refuses a new opportunity for a call that is closed in the database.
 * On a real database over `fabrika_app` (NOBYPASSRLS, asserted).
 *
 * Three entries reach the action: the call detail button and the call list link (both `fromCall: true`),
 * and the manual form (`fromCall` absent). All three must refuse with CALL_CLOSED and write nothing.
 * The closed test reads the stored Topic with `effectiveTopicStatus` (a passed deadline counts as closed).
 *
 *  - a stored CLOSED call is refused, from all three entries;
 *  - an OPEN call whose deadline has passed is refused (effective CLOSED);
 *  - an OPEN call with no deadline, an OPEN call with a future deadline, and a FORTHCOMING call are accepted;
 *  - a call code not stored in the database, and an opportunity with no call, are accepted as before;
 *  - the refusal is a value (not a thrown error) and carries no opportunity, so nothing is buffered;
 *  - during a database outage a call-bearing create is refused as DATABASE_UNAVAILABLE and buffered by no path;
 *  - an outage with no call still uses the buffer, as before.
 */

const SUITE = 'ng700-closed-call-create.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng700-${Date.now().toString(36)}`;

const state = vi.hoisted(() => ({
  rls: undefined as PrismaClient | undefined,
  outage: false,
}));
const session = vi.hoisted(() => ({ tenantId: '', userId: '', role: 'TENANT_OWNER' }));

vi.mock('@/lib/auth', () => ({
  auth: async () => ({ user: { id: session.userId }, tenantId: session.tenantId, role: session.role }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
// The pilot and module gates are separate checks with their own tests (M5 is ON for this tenant).
// Here the simulated outage must reach the write itself, not the gates that run before it.
vi.mock('@/lib/tenant', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tenant')>();
  return { ...actual, assertTenantActionWritable: async () => undefined };
});
vi.mock('@/lib/modules/access', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/modules/access')>();
  return { ...actual, assertModuleAccess: async () => ({ allowed: true }) };
});
vi.mock('@/lib/scoring/g0-compute', () => ({ rescoreOpportunityG0: async () => null }));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) => {
      if (state.outage) {
        // Shape of a Prisma "server unreachable" error (P1001), which isDatabaseUnavailable recognises.
        const e = Object.assign(new Error("Can't reach database server"), { code: 'P1001' });
        return Promise.reject(e);
      }
      return actual.withTenantOn(state.rls!, tenantId, cb);
    },
  };
});

const { createDbClient } = await import('@/lib/db');
const actions = await import('@/app/[locale]/(app)/[workspace]/pipeline/actions');

type Tenant = { tenantId: string; userId: string; ws1: string; ws1Slug: string };

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
const programmes: string[] = [];
let t1: Tenant;
let seq = 0;

const HOUR = 3_600_000;
const PAST = new Date(Date.now() - 48 * HOUR);
const FUTURE = new Date(Date.now() + 30 * 24 * HOUR);

async function makeTenant(key: string): Promise<Tenant> {
  const tenant = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(tenant.id);
  await admin!.moduleState.create({ data: { tenantId: tenant.id, moduleId: 'M5', status: 'ON', changedBy: 'ng700 test' } });
  const user = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: `Yazar ${key}` } });
  users.push(user.id);
  await admin!.membership.create({ data: { tenantId: tenant.id, userId: user.id, role: 'TENANT_OWNER' } });
  const ws = await admin!.workspace.create({
    data: { tenantId: tenant.id, name: `${RUN} ${key} A`, slug: `${RUN}-${key}-a` },
    select: { id: true },
  });
  return { tenantId: tenant.id, userId: user.id, ws1: ws.id, ws1Slug: `${RUN}-${key}-a` };
}

/** One stored Topic with the given status and deadline. Returns its identifier. */
async function storeTopic(status: 'OPEN' | 'FORTHCOMING' | 'CLOSED', nextDeadlineAt: Date | null): Promise<string> {
  seq += 1;
  const identifier = `${RUN}-TOPIC-${seq}`;
  const programme = await admin!.programme.create({ data: { id: `${identifier}-P`, name: RUN, sourceKey: `${identifier}-P` } });
  programmes.push(programme.id);
  const call = await admin!.call.create({
    data: { programmeId: programme.id, callIdentifier: `${identifier}-CALL`, title: RUN },
  });
  await admin!.topic.create({
    data: {
      callId: call.id,
      identifier,
      title: `${RUN} topic ${seq}`,
      status,
      deadlines: [],
      nextDeadlineAt,
    },
  });
  return identifier;
}

async function liveCountFor(t: Tenant, topicId: string): Promise<number> {
  return admin!.opportunity.count({
    where: { tenantId: t.tenantId, workspaceId: t.ws1, topicId, deletedAt: null },
  });
}

/** The three entries of NG-700: the detail button and the list link send `fromCall: true`; the form does not. */
const ENTRIES = [
  { entry: 'detail button', fromCall: true },
  { entry: 'list link', fromCall: true },
  { entry: 'manual form', fromCall: undefined },
] as const;

function create(t: Tenant, topicId: string | undefined, fromCall: boolean | undefined) {
  return actions.createOpportunity({
    workspaceSlug: t.ws1Slug,
    title: `${RUN} opp`,
    topicId,
    fromCall,
  });
}

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:rls-role`.';
    return;
  }
  state.rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  try {
    await state.rls.$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await assertRlsSubjectRole(state.rls, SUITE);
  t1 = await makeTenant('one');
  session.tenantId = t1.tenantId;
  session.userId = t1.userId;
  ready = true;
});

afterAll(async () => {
  if (admin) {
    await admin.opportunity.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } });
    await admin.workspace.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } });
    await admin.topic.deleteMany({ where: { identifier: { startsWith: RUN } } });
    await admin.call.deleteMany({ where: { callIdentifier: { startsWith: RUN } } });
    await admin.programme.deleteMany({ where: { id: { in: presentIds(programmes) } } });
    await admin.tenant.deleteMany({ where: { id: { in: presentIds(tenants) } } });
    await admin.user.deleteMany({ where: { id: { in: presentIds(users) } } });
    await admin.$disconnect();
  }
  await state.rls?.$disconnect();
});

/** Skips (with the reason in the log) when no database is configured; CI fails instead (skipOrFailInCi). */
const it = (name: string, fn: () => Promise<void>) =>
  test(name, async () => {
    if (!ready) {
      console.warn(`[${SUITE}] skipped: ${skipReason}`);
      return;
    }
    await fn();
  });

describe('NG-700: a closed call cannot take a new opportunity', () => {
  for (const { entry, fromCall } of ENTRIES) {
    it(`refuses a stored CLOSED call from the ${entry} and writes nothing`, async () => {
      const topic = await storeTopic('CLOSED', FUTURE);
      const res = await create(t1, topic, fromCall);
      expect(res).toEqual({ success: false, error: 'CALL_CLOSED' });
      expect(await liveCountFor(t1, topic)).toBe(0);
    });

    it(`refuses an OPEN call whose deadline has passed from the ${entry} and writes nothing`, async () => {
      const topic = await storeTopic('OPEN', PAST);
      const res = await create(t1, topic, fromCall);
      expect(res).toEqual({ success: false, error: 'CALL_CLOSED' });
      expect(await liveCountFor(t1, topic)).toBe(0);
    });
  }

  it('accepts an OPEN call with no deadline', async () => {
    const topic = await storeTopic('OPEN', null);
    const res = await create(t1, topic, true);
    expect(res).toMatchObject({ success: true });
    expect(await liveCountFor(t1, topic)).toBe(1);
  });

  it('accepts an OPEN call with a future deadline', async () => {
    const topic = await storeTopic('OPEN', FUTURE);
    const res = await create(t1, topic, false);
    expect(res).toMatchObject({ success: true });
    expect(await liveCountFor(t1, topic)).toBe(1);
  });

  it('accepts a FORTHCOMING call with no deadline', async () => {
    const topic = await storeTopic('FORTHCOMING', null);
    const res = await create(t1, topic, true);
    expect(res).toMatchObject({ success: true });
    expect(await liveCountFor(t1, topic)).toBe(1);
  });

  it('accepts a call code the database does not store, as before', async () => {
    const code = `${RUN}-NOT-SYNCED-${Date.now().toString(36)}`;
    const res = await create(t1, code, true);
    expect(res).toMatchObject({ success: true });
    expect(await liveCountFor(t1, code)).toBe(1);
  });

  it('accepts an opportunity with no call, as before', async () => {
    const res = await create(t1, undefined, false);
    expect(res).toMatchObject({ success: true });
  });

  it('a refusal is a value with no opportunity, so nothing is buffered', async () => {
    const topic = await storeTopic('CLOSED', FUTURE);
    const res = await create(t1, topic, true);
    expect(res).not.toHaveProperty('opportunity');
    expect(res).not.toMatchObject({ error: 'DATABASE_UNAVAILABLE' });
    expect(await liveCountFor(t1, topic)).toBe(0);
  });

  it('during a database outage a call-bearing create is refused, not buffered', async () => {
    const topic = await storeTopic('OPEN', FUTURE);
    state.outage = true;
    try {
      const res = await create(t1, topic, false);
      expect(res).toEqual({ success: false, error: 'DATABASE_UNAVAILABLE' });
    } finally {
      state.outage = false;
    }
    expect(await liveCountFor(t1, topic)).toBe(0);
  });

  it('during a database outage an opportunity with no call is still buffered, as before', async () => {
    state.outage = true;
    try {
      const res = await create(t1, undefined, false);
      expect(res).toMatchObject({ success: true });
      expect(res).toHaveProperty('opportunity');
    } finally {
      state.outage = false;
    }
  });
});
