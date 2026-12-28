/**
 * NG-648 item 7 — the M0 module gate on GET /api/m0/open-calls, with no stub on the gate.
 *
 * `.live`: needs DATABASE_URL and DATABASE_URL_RLS_TEST (`pnpm db:setup`). Only the session is stubbed
 * (`auth()` returns this test's user and tenant), the same way the other live suites do it. Everything after
 * the session is real: requireTenantApi, assertModuleAccess (ModuleState row + getEntitlements from the plan
 * catalogue), the route, the loader, withTenant and RLS.
 *
 * M0 is "Yakında" (`statusBadge: 'soon'` in `src/modules/m0/manifest.ts`), so the real gate refuses it with
 * COMING_SOON before it reads the ModuleState row. Measured here: every row state → 403 COMING_SOON. A 200 for
 * M0 needs the manifest changed (NG-648 does not), so this suite proves the refusal, not the open path.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@prisma/client';
import { createDbClient } from '@/lib/db';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

const SUITE = 'm0-open-calls-gate.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng648g-${Date.now().toString(36)}`;

const session = vi.hoisted(() => ({ current: null as null | { user: { id: string }; tenantId: string; role: string; isPlatformAdmin: boolean } }));

vi.mock('@/lib/auth', () => ({ auth: async () => session.current }));

vi.mock('@/lib/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/db')>();
  const { envValue: readEnv } = await import('./helpers/dotenv');
  const url = readEnv('DATABASE_URL_RLS_TEST');
  if (!url) return real;
  const client = real.createDbClient(url);
  return {
    ...real,
    prisma: client,
    withTenant: <T,>(tenantId: string, cb: Parameters<typeof real.withTenant<T>>[1]) =>
      real.withTenantOn(client, tenantId, cb),
  };
});

let rls: PrismaClient | undefined;
let admin: PrismaClient | undefined;
let server: http.Server | undefined;
let base = '';
let ready = false;
let dbConnected = false;
let skipReason = '';
let tenantId = '';

function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  import('@/app/api/m0/open-calls/route').then(async ({ GET }) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const response = await GET(new NextRequest(url, { method: req.method ?? 'GET' }));
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      if (key !== 'content-length') headers[key] = value;
    });
    res.writeHead(response.status, headers);
    res.end(await response.text());
  }).catch((e: unknown) => {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(String(e));
  });
}

async function getJson(query = '') {
  const res = await fetch(`${base}/api/m0/open-calls${query}`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The M0 row the gate reads, and whether the plan keeps M0 for this tenant (a grandfathered row). */
async function setM0(status: 'OFF' | 'ON', grandfathered: boolean): Promise<void> {
  await admin!.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId, moduleId: 'M0' } },
    update: { status, grandfathered },
    create: { tenantId, moduleId: 'M0', status, grandfathered },
  });
}

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:setup`.';
    return;
  }
  rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  try {
    await rls.$connect();
    await assertRlsSubjectRole(rls, SUITE);
    dbConnected = true;
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  const t = await admin.tenant.create({
    data: { name: `${RUN} tenant`, slug: `${RUN}-tenant`, country: 'TR', kind: 'ORGANIZATION', orgType: 'UNIVERSITY' },
    select: { id: true },
  });
  tenantId = t.id;
  await admin.tenantProfile.create({
    data: {
      tenantId,
      capabilities: `${RUN} capabilities`,
      keywords: ['turizm'],
      naceCodes: [],
      trlRange: [3, 6],
      preferredRoles: [],
    },
  });
  server = http.createServer(handle);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  session.current = { user: { id: `${RUN}-user` }, tenantId, role: 'MEMBER', isPlatformAdmin: false };
  ready = true;
});

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  if (dbConnected && admin) {
    await admin.moduleState.deleteMany({ where: { tenantId: { in: presentIds([tenantId]) } } });
    await admin.tenant.deleteMany({ where: { id: { in: presentIds([tenantId]) } } });
  }
  await rls?.$disconnect();
  await admin?.$disconnect();
});

const guard = () => {
  if (!ready) return skipReason || 'not ready';
  return false;
};

describe('GET /api/m0/open-calls: the real module gate (live, real HTTP, no gate stub)', () => {
  // Measured on the real gate (NG-648): M0 is "Yakında" (`statusBadge: 'soon'`), and decideModuleAccess
  // checks that BEFORE the ModuleState row. So for M0 the refusal today is COMING_SOON, whatever the row says.
  // MODULE_OFF and 200 cannot be reached for M0 without changing its manifest, which NG-648 does not do.

  test('M0 grandfathered and OFF → 403 COMING_SOON (the real code; MODULE_OFF is unreachable for M0 today)', async () => {
    if (guard()) return;
    await setM0('OFF', true);
    const r = await getJson();
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: 'forbidden', code: 'COMING_SOON', module: 'M0' });
  });

  test('M0 grandfathered and ON → still 403 COMING_SOON (a row cannot open a "Yakında" module)', async () => {
    if (guard()) return;
    await setM0('ON', true);
    const r = await getJson('?page=1&pageSize=5');
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: 'forbidden', code: 'COMING_SOON', module: 'M0' });
  });

  test('M0 ON, not in the plan → still 403 COMING_SOON (the plan branch is not reached for M0)', async () => {
    if (guard()) return;
    await setM0('ON', false);
    const r = await getJson();
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ error: 'forbidden', module: 'M0', code: 'COMING_SOON' });
  });

  test('no ModuleState row at all → refused, never read as open', async () => {
    if (guard()) return;
    await admin!.moduleState.deleteMany({ where: { tenantId: requireId(tenantId, 'tenantId'), moduleId: 'M0' } });
    const r = await getJson();
    expect(r.status).toBe(403);
    expect(r.body.module).toBe('M0');
  });

  // NG-629: the route that opens a call's reasons stands behind the same door, whatever the row says.
  test('POST /api/m0/open-calls/check → 403 COMING_SOON with M0 OFF, ON and grandfathered; no check is used', async () => {
    if (guard()) return;
    const { POST } = await import('@/app/api/m0/open-calls/check/route');
    for (const [status, grandfathered] of [['OFF', true], ['ON', true], ['ON', false]] as const) {
      await setM0(status, grandfathered);
      const res = await POST(new NextRequest('http://127.0.0.1/api/m0/open-calls/check', { method: 'POST', body: '{"identifier":"x"}' }));
      const body = await res.json();
      console.log('CHECK_ROUTE_REAL_MANIFEST', status, grandfathered, res.status, JSON.stringify(body));
      expect([res.status, body]).toEqual([403, { error: 'forbidden', code: 'COMING_SOON', module: 'M0' }]);
    }
    expect(await admin!.callFitCheck.count({ where: { tenantId: requireId(tenantId, 'tenantId') } })).toBe(0);
  });
});
