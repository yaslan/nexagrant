/**
 * NG-667 — GET /api/m0/open-calls under a full queue, a failing read and a client that has gone.
 * The route is real; the session, module and plan gates, the database and the call loader are stubbed, so the
 * test shows what the route does with its place and its per-minute allowance, not the data.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { pendingCount, takePlace, MAX_PENDING } from '@/modules/m0/server/scoring-queue';

const spies = vi.hoisted(() => ({
  loadOpenCalls: vi.fn(),
  userId: 'u-default',
}));

vi.mock('@/lib/tenant', () => ({
  requireTenantApi: async () => ({
    ok: true,
    scope: { tenantId: 't-1', userId: spies.userId, role: 'MEMBER' },
  }),
}));

vi.mock('@/lib/billing/nexagrant/route-gate', () => ({ ngGateResponse: async () => null }));

vi.mock('@/lib/billing/nexagrant/usage', () => ({
  readEligibilityChecks: async () => ({
    allowance: { limit: null, used: 0, remaining: null, renewsAt: '2027-01-01T00:00:00.000Z' },
    opened: new Set<string>(),
  }),
}));

vi.mock('@/lib/db', () => ({ withTenant: async (_tenantId: string, cb: (tx: unknown) => unknown) => cb({}) }));

vi.mock('@/lib/modules/access', () => ({
  assertModuleAccess: async () => undefined,
  ModuleAccessError: class ModuleAccessError extends Error {},
}));

vi.mock('@/modules/m0/server/http', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/modules/m0/server/http')>();
  return { ...real, callFitRefusal: async () => null };
});

vi.mock('@/modules/m0/server/call-fit-data', () => ({
  loadTenantProfile: async () => ({}),
  loadOpenCalls: (...args: unknown[]) => spies.loadOpenCalls(...args),
}));

vi.mock('@/modules/m0/server/call-fit', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/modules/m0/server/call-fit')>();
  return {
    ...real,
    profileGate: () => ({
      ok: true,
      profile: { country: 'TR', orgType: 'SME', trlRange: [4, 7], keywords: ['turizm'] },
    }),
  };
});

const { GET } = await import('@/app/api/m0/open-calls/route');

const CALLS = [
  {
    identifier: 'C-1',
    title: 'Turizm agenda',
    keywords: ['turizm'],
    description: null,
    callTitle: null,
    eligibleCountries: ['TR'],
    eligibleApplicantTypes: [],
    trl: 5,
    deadlineAts: ['2027-09-01T17:00:00.000Z'],
  },
];

function request(signal?: AbortSignal): NextRequest {
  return new NextRequest('http://localhost/api/m0/open-calls?page=1&pageSize=20', signal ? { signal } : undefined);
}

describe('GET /api/m0/open-calls under the queue bound (NG-667)', () => {
  beforeEach(() => {
    spies.loadOpenCalls.mockReset();
    spies.loadOpenCalls.mockResolvedValue(CALLS);
  });

  it('a full queue answers 503 with Retry-After before the call list is read', async () => {
    spies.userId = 'u-full';
    const held: Array<() => void> = [];
    for (let i = 0; i < MAX_PENDING; i += 1) held.push(takePlace()!);
    try {
      const res = await GET(request());
      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBe('7');
      await expect(res.json()).resolves.toEqual({ error: 'overloaded' });
      expect(spies.loadOpenCalls).not.toHaveBeenCalled();
    } finally {
      held.forEach((leave) => leave());
    }
  });

  it('the per-minute allowance of a refused request is given back: 30 successful reads still follow one 503', async () => {
    spies.userId = 'u-refund';
    const held: Array<() => void> = [];
    for (let i = 0; i < MAX_PENDING; i += 1) held.push(takePlace()!);
    expect((await GET(request())).status).toBe(503);
    held.forEach((leave) => leave());

    // Had the 503 kept its count, the 30th read would be 429 (30 per minute).
    for (let i = 0; i < 30; i += 1) {
      const res = await GET(request());
      expect(res.status, `read ${i + 1}`).toBe(200);
    }
    expect((await GET(request())).status).toBe(429);
  });

  it('a place is given back when the read fails: the bound is not lost on the error path', async () => {
    spies.userId = 'u-fail';
    const before = pendingCount();
    spies.loadOpenCalls.mockRejectedValueOnce(new Error('db down'));
    await expect(GET(request())).rejects.toThrow('db down');
    expect(pendingCount()).toBe(before);
  });

  it('after the queue drains, admission works again (a request below the bound is served)', async () => {
    spies.userId = 'u-drain';
    const held: Array<() => void> = [];
    for (let i = 0; i < MAX_PENDING; i += 1) held.push(takePlace()!);
    expect((await GET(request())).status).toBe(503);
    held.forEach((leave) => leave());
    expect((await GET(request())).status).toBe(200);
  });

  it('a client that has gone away gets no scored body (499) and its place is given back', async () => {
    spies.userId = 'u-gone';
    const before = pendingCount();
    const controller = new AbortController();
    controller.abort();
    const res = await GET(request(controller.signal));
    expect(res.status).toBe(499);
    expect(pendingCount()).toBe(before);
  });
});
