/**
 * NG-667 — GET /api/m0/open-calls under a full queue, a failing read and a client that has gone.
 * The route is real; the session, module and plan gates, the database and the call loader are stubbed, so the
 * test shows what the route does with its place and its per-minute allowance, not the data.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  enqueue,
  MAX_PENDING,
  MAX_PENDING_PER_TENANT,
  pendingCount,
  takePlace,
  tenantPendingCount,
} from '@/modules/m0/server/scoring-queue';

const spies = vi.hoisted(() => ({
  loadOpenCalls: vi.fn(),
  userId: 'u-default',
  tenantId: 't-1',
  /** Tenant whose profile read waits on `profileGate` (keeps its place open). */
  blockTenant: null as string | null,
  profileGate: null as Promise<void> | null,
  /** NG-695: false = no session (401). */
  session: true,
  /** NG-695: true = the module/role gate refuses the request (403). */
  refuse: false,
}));

vi.mock('@/lib/tenant', async () => {
  const { NextResponse } = await import('next/server');
  return {
    requireTenantApi: async () =>
      spies.session
        ? { ok: true, scope: { tenantId: spies.tenantId, userId: spies.userId, role: 'MEMBER' } }
        : { ok: false, response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) },
  };
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Lets pending microtasks and I/O callbacks run (a few macrotask turns). */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise<void>((r) => setImmediate(r));
}

/** Takes MAX_PENDING places spread over tenants, each at its own cap, so the queue is full. */
function fillQueue(): Array<() => void> {
  const held: Array<() => void> = [];
  for (let i = 0; i < MAX_PENDING; i += 1) {
    const leave = takePlace(`f-${Math.floor(i / MAX_PENDING_PER_TENANT)}`);
    if (leave === null) throw new Error(`place ${i} refused`);
    held.push(leave);
  }
  return held;
}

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
  const { NextResponse } = await import('next/server');
  return {
    ...real,
    callFitRefusal: async () =>
      spies.refuse ? NextResponse.json({ error: 'forbidden', code: 'ROLE' }, { status: 403 }) : null,
  };
});

vi.mock('@/modules/m0/server/call-fit-data', () => ({
  loadTenantProfile: async (tenantId: string) => {
    if (spies.blockTenant === tenantId && spies.profileGate) await spies.profileGate;
    return {};
  },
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
    spies.tenantId = 't-1';
    spies.blockTenant = null;
    spies.profileGate = null;
  });

  it('a full queue answers 503 with Retry-After before the call list is read', async () => {
    spies.userId = 'u-full';
    const held = fillQueue();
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
    const held = fillQueue();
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
    const held = fillQueue();
    expect((await GET(request())).status).toBe(503);
    held.forEach((leave) => leave());
    expect((await GET(request())).status).toBe(200);
  });

  it('NG-680 per-tenant: one tenant holding its cap does not turn another tenant away', async () => {
    // Tenant "a" blocks inside its profile read, so its requests keep their places. It fills its cap (100); the
    // next request of "a" is refused, and tenant "b" is still served: 400 places shared by many tenants, not one.
    const gate = deferred();
    spies.blockTenant = 'a';
    spies.tenantId = 'a';
    spies.profileGate = gate.promise;
    const blocked: Array<Promise<Response>> = [];
    const probes: Array<Promise<Response>> = [];
    // One user per request: the per-user allowance (30 a minute) is not what this test measures.
    for (let i = 0; i < MAX_PENDING_PER_TENANT; i += 1) {
      spies.userId = `a-user-${i}`;
      blocked.push(GET(request()));
    }
    try {
      await settle();
      expect(tenantPendingCount('a')).toBe(MAX_PENDING_PER_TENANT);

      // The 101st request of "a" must be refused at once. Without the cap it is admitted and waits on the same gate,
      // so a bounded wait turns that into a clear failure in about 2 s, not a 30 s test timeout.
      const probeA = GET(request());
      probes.push(probeA);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stillPending = new Promise<'still-pending'>((resolve) => {
        timer = setTimeout(() => resolve('still-pending'), 2000);
      });
      const early = await Promise.race([probeA, stillPending]).finally(() => clearTimeout(timer));
      if (early === 'still-pending') {
        throw new Error('NG-680 per-tenant: the 101st request of tenant "a" was admitted while "a" holds its cap of 100');
      }
      expect(early.status).toBe(503);
      expect(early.headers.get('Retry-After')).toBe('7');

      spies.tenantId = 'b';
      spies.userId = 'b-user';
      const servedB = await GET(request());
      expect(servedB.status).toBe(200);
    } finally {
      gate.resolve();
      // A probe that was admitted (only if the cap is broken) must not stay pending after the test.
      await Promise.all(probes);
      for (const res of await Promise.all(blocked)) expect(res.status).toBe(200);
      spies.blockTenant = null;
    }
    expect(tenantPendingCount('a')).toBe(0);
  });

  it('NG-680 abort: a client that goes away while its calls are being read keeps its place until the read ends', async () => {
    const gate = deferred();
    spies.blockTenant = 'c';
    spies.tenantId = 'c';
    spies.userId = 'c-user';
    spies.profileGate = gate.promise;
    const before = pendingCount();
    const controller = new AbortController();
    const pending = GET(request(controller.signal));
    await settle();
    controller.abort();
    await settle();
    expect(pendingCount()).toBe(before + 1);
    gate.resolve();
    expect((await pending).status).toBe(499);
    expect(pendingCount()).toBe(before);
  });

  it('NG-680 abort: a client that goes away while its job waits in the queue gives its place back at once', async () => {
    const queueGate = deferred();
    const blocker = enqueue(() => queueGate.promise);
    spies.blockTenant = null;
    spies.tenantId = 'd';
    spies.userId = 'd-user';
    const before = pendingCount();
    const controller = new AbortController();
    try {
      const pending = GET(request(controller.signal));
      await settle();
      expect(pendingCount()).toBe(before + 1);
      controller.abort();
      await settle();
      expect(pendingCount()).toBe(before);
      queueGate.resolve();
      await blocker;
      expect((await pending).status).toBe(499);
    } finally {
      queueGate.resolve();
      await blocker;
    }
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

describe('GET /api/m0/open-calls: early queue check (NG-695)', () => {
  beforeEach(() => {
    spies.loadOpenCalls.mockReset();
    spies.loadOpenCalls.mockResolvedValue(CALLS);
    spies.tenantId = 't-1';
    spies.blockTenant = null;
    spies.profileGate = null;
    spies.session = true;
    spies.refuse = false;
  });

  it('a full queue answers 503 ahead of the module and role gate, so an unauthorized user is not told 403', async () => {
    spies.refuse = true;
    spies.userId = 'n-full';
    const held = fillQueue();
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

  it('with room in the queue, the module refusal is still 403 (the refusal order is unchanged when not full)', async () => {
    spies.refuse = true;
    spies.userId = 'n-room';
    const before = pendingCount();
    const res = await GET(request());
    expect(res.status).toBe(403);
    expect(spies.loadOpenCalls).not.toHaveBeenCalled();
    expect(pendingCount()).toBe(before);
  });

  it('a request without a session is 401, whether the queue is full or not', async () => {
    spies.session = false;
    spies.userId = 'n-anon-open';
    expect((await GET(request())).status).toBe(401);

    spies.userId = 'n-anon-full';
    const held = fillQueue();
    try {
      expect((await GET(request())).status).toBe(401);
    } finally {
      held.forEach((leave) => leave());
    }
  });

  it('an early 503 reserves no place and takes no per-minute allowance: 31 refused requests, then 30 reads are served', async () => {
    spies.userId = 'n-allow';
    const held = fillQueue();
    const before = pendingCount();
    try {
      // More than the 30 per minute: were the early 503 to count, the reads after the queue drains would hit 429.
      for (let i = 0; i < 31; i += 1) {
        expect((await GET(request())).status, `refused ${i + 1}`).toBe(503);
      }
      expect(pendingCount()).toBe(before);
    } finally {
      held.forEach((leave) => leave());
    }
    for (let i = 0; i < 30; i += 1) {
      expect((await GET(request())).status, `read ${i + 1}`).toBe(200);
    }
  });

  it('a user who spent the per-minute allowance gets 503 while the queue is full, and 429 once it has room', async () => {
    spies.userId = 'n-spent';
    for (let i = 0; i < 30; i += 1) {
      expect((await GET(request())).status, `read ${i + 1}`).toBe(200);
    }
    // The early check answers before the per-minute limiter, so a full queue gives 503 (not 429) to this user.
    const held = fillQueue();
    try {
      expect((await GET(request())).status).toBe(503);
    } finally {
      held.forEach((leave) => leave());
    }
    // With room in the queue the same user reaches the limiter and is refused by it: 429.
    expect((await GET(request())).status).toBe(429);
  });

  it('an unauthorized request refused by the module holds no place', async () => {
    spies.refuse = true;
    spies.userId = 'n-no-place';
    const before = pendingCount();
    const tenantBefore = tenantPendingCount('t-1');
    expect((await GET(request())).status).toBe(403);
    expect(pendingCount()).toBe(before);
    expect(tenantPendingCount('t-1')).toBe(tenantBefore);
  });

  it('a tenant at its share is refused early, and another tenant is not refused by the early check', async () => {
    const held: Array<() => void> = [];
    for (let i = 0; i < MAX_PENDING_PER_TENANT; i += 1) {
      const leave = takePlace('share-a');
      if (leave === null) throw new Error(`share place ${i} refused`);
      held.push(leave);
    }
    try {
      spies.refuse = true;
      spies.tenantId = 'share-a';
      spies.userId = 'n-share-a';
      expect((await GET(request())).status).toBe(503);

      spies.tenantId = 'share-b';
      spies.userId = 'n-share-b';
      expect((await GET(request())).status).toBe(403);
    } finally {
      held.forEach((leave) => leave());
    }
  });
});
