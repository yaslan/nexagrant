import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

/**
 * NG-498 (NG-202 B3) — credit reservations left open by a crashed process, on a real Postgres through the
 * REAL `src/lib/llm.ts` and `src/modules/m18/server/ai-credits.ts`:
 *
 *  1. a reservation whose process died (no refund, no settle) is refunded ONCE by the reconciler; a second
 *     run writes nothing;
 *  2. a delivered reservation (settle marker) is never refunded;
 *  3. a refund followed by a late settle (NG-498 B-2): the settle is a no-op and an `llm-settle` alert is
 *     written, the delivered result is not silently free;
 *  4. the guards: `before` younger than MIN_IN_FLIGHT_MINUTES and an unknown module are refused.
 *
 * Only the clock is shaped: debits are backdated (createdAt) so they fall outside the in-flight window. No
 * AI provider is called (the reconciler and the credit helpers never reach one). `.live`: needs `pnpm
 * db:setup` (seeded catalogue) and `pnpm db:rls-role`; run it through the isolated gate.
 */

const SUITE = 'ai-reservation-reconcile.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng498-${Date.now().toString(36)}`;
const MIN = 60_000;

const state = vi.hoisted(() => ({ rls: undefined as PrismaClient | undefined }));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) => actual.withTenantOn(state.rls!, tenantId, cb),
  };
});

const { createDbClient } = await import('@/lib/db');
vi.mock('@/lib/env', async (importOriginal) => {
  // NG-501: the real generateCompletion needs a provider key to reach `fetch`; only the key is supplied.
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get: (target, prop) => (prop === 'ANTHROPIC_API_KEY' ? 'test-key' : Reflect.get(target, prop)),
    }),
  };
});

const { aiCreditEntry } = await import('@/lib/billing/catalog');
const { withTenant } = await import('@/lib/db');
const llm = await import('@/lib/llm');
const { GENERIC_SETTLE_FLOOR, reconcileAiReservations, MIN_IN_FLIGHT_MINUTES } = await import('@/lib/ai-reservation-reconcile');
const { reserveM18Action, releaseM18Action, settleM18Action } = await import('@/modules/m18/server/ai-credits');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];

async function makeTenant(key: string, grant: number): Promise<string> {
  const t = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(t.id);
  await admin!.creditLedger.create({ data: { tenantId: t.id, delta: grant, reason: 'purchase' } });
  const u = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: key } });
  users.push(u.id);
  await admin!.membership.create({ data: { tenantId: t.id, userId: u.id, role: 'MEMBER' } });
  return t.id;
}

/** Moves the reservation's rows out of the in-flight window: they are "old" from the reconciler's view. */
async function backdate(tenantId: string, refId: string) {
  await admin!.creditLedger.updateMany({
    where: { tenantId: requireId(tenantId, 'tenantId'), refId: requireId(refId, 'refId') },
    data: { createdAt: new Date(Date.now() - 60 * MIN) },
  });
}

/** The tenant's ledger without the opening purchase, oldest first. */
async function moves(tenantId: string) {
  return admin!.creditLedger.findMany({
    where: { tenantId, reason: { not: 'purchase' } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { reason: true, delta: true, refId: true },
  });
}

async function balance(tenantId: string): Promise<number> {
  const r = await admin!.creditLedger.aggregate({ where: { tenantId }, _sum: { delta: true } });
  return r._sum.delta ?? 0;
}

const WINDOW = () => ({
  since: new Date(Date.now() - 2 * 60 * MIN),
  before: new Date(Date.now() - 30 * MIN),
});
/**
 * WINDOW is relative to now, the production floor (GENERIC_SETTLE_FLOOR) is a fixed date. The tests that use
 * WINDOW with a generic module inject a floor older than every fixture, so they do not depend on the machine's
 * clock. The production floor has its own test below (NG-532).
 */
const TEST_GENERIC_FLOOR = new Date('2026-01-01T00:00:00Z');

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
  ready = true;
});

afterAll(async () => {
  if (admin) {
    for (const id of presentIds(tenants)) await admin.tenant.delete({ where: { id } }).catch(() => {});
    await admin.user.deleteMany({ where: { id: { in: presentIds(users) } } }).catch(() => {});
  }
  await Promise.all([state.rls, admin].map((c) => c?.$disconnect().catch(() => {})));
});

describe('AI credit reservations left open by a crash (NG-498)', () => {
  beforeAll(() => {
    if (!ready) skipOrFailInCi(SUITE, skipReason || 'live database not ready');
  });

  test('a crashed reservation is refunded once; a second run refunds nothing and writes nothing', async () => {
    if (!ready) return;
    const price = aiCreditEntry('M18', 'enrich-organization')!.credits;
    const tenantId = await makeTenant('crash', 10);
    const { refId } = await reserveM18Action(tenantId, 'enrich-organization');
    // The process dies here: no refund, no settle.
    await backdate(tenantId, refId);
    expect(await balance(tenantId)).toBe(10 - price);

    const dry = await reconcileAiReservations({ ...WINDOW(), modules: ['M18'], apply: false });
    expect(dry.orphans.map((o) => o.refId)).toContain(refId);
    expect(await balance(tenantId)).toBe(10 - price); // dry-run wrote nothing

    const startedAt = new Date();
    const first = await reconcileAiReservations({ ...WINDOW(), modules: ['M18'], apply: true });
    expect(first.orphans.map((o) => o.refId)).toContain(refId);
    expect(first.failed).toBe(0);
    expect(await balance(tenantId)).toBe(10);
    expect(await moves(tenantId)).toEqual([
      expect.objectContaining({ reason: 'usage:M18', delta: -price, refId }),
      expect.objectContaining({ reason: 'refund:M18', delta: price, refId }),
    ]);
    // The run's summary alert (SystemAlert) is written when something was refunded.
    expect(await admin!.systemAlert.count({ where: { source: 'llm-reconcile', createdAt: { gte: startedAt } } })).toBeGreaterThanOrEqual(1);

    const second = await reconcileAiReservations({ ...WINDOW(), modules: ['M18'], apply: true });
    expect(second.orphans.map((o) => o.refId)).not.toContain(refId);
    expect(await balance(tenantId)).toBe(10);
    expect((await moves(tenantId)).length).toBe(2);
  });

  test('a delivered reservation (settle marker) is never refunded', async () => {
    if (!ready) return;
    const price = aiCreditEntry('M18', 'enrich-organization')!.credits;
    const tenantId = await makeTenant('settled', 10);
    const { refId } = await reserveM18Action(tenantId, 'enrich-organization');
    await settleM18Action(tenantId, refId);
    await backdate(tenantId, refId);

    const result = await reconcileAiReservations({ ...WINDOW(), modules: ['M18'], apply: true });

    expect(result.orphans.map((o) => o.refId)).not.toContain(refId);
    expect(await balance(tenantId)).toBe(10 - price);
    expect(await moves(tenantId)).toEqual([
      expect.objectContaining({ reason: 'usage:M18', delta: -price, refId }),
      expect.objectContaining({ reason: 'settle:M18', delta: 0, refId }),
    ]);
  });

  test('refund, then a late settle (NG-498 B-2): the settle is a no-op and an llm-settle alert is written', async () => {
    if (!ready) return;
    const price = aiCreditEntry('M18', 'enrich-organization')!.credits;
    const tenantId = await makeTenant('late-settle', 10);
    const { refId } = await reserveM18Action(tenantId, 'enrich-organization');
    await releaseM18Action(tenantId, refId);

    await settleM18Action(tenantId, refId);

    expect(await balance(tenantId)).toBe(10);
    expect(await moves(tenantId)).toEqual([
      expect.objectContaining({ reason: 'usage:M18', delta: -price, refId }),
      expect.objectContaining({ reason: 'refund:M18', delta: price, refId }),
    ]);
    expect(
      await admin!.systemAlert.count({
        where: { source: 'llm-settle', level: 'error', meta: { path: ['reservation'], equals: refId } },
      }),
    ).toBe(1);
  });

  test('guards: a before younger than MIN_IN_FLIGHT_MINUTES, and an unknown module, are refused', async () => {
    if (!ready) return;
    await expect(
      reconcileAiReservations({ since: new Date(Date.now() - 60 * MIN), before: new Date(), modules: ['M18'], apply: false }),
    ).rejects.toThrow(`at least ${MIN_IN_FLIGHT_MINUTES} minutes`);
    await expect(
      reconcileAiReservations({ ...WINDOW(), modules: ['M99'], apply: false }),
    ).rejects.toThrow(/unknown module M99/);
  });
});

describe('generic generateCompletion reservations (NG-501)', () => {
  beforeAll(() => {
    if (!ready) skipOrFailInCi(SUITE, skipReason || 'live database not ready');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('a delivered M2 call is settled in its usage transaction and is not refunded by the reconciler', async () => {
    if (!ready) return;
    const price = aiCreditEntry('M2', 'concept_note_draft')!.credits;
    const tenantId = await makeTenant('m2-delivered', 10);
    // Only the provider is replaced: the real generateCompletion runs against the real database.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ content: [{ type: 'text', text: 'generated' }], usage: { input_tokens: 100, output_tokens: 50 } }),
      }),
    );

    const result = await llm.generateCompletion({
      tenantId,
      userId: users[users.length - 1]!,
      module: 'M2',
      purpose: 'concept_note_draft',
      prompt: 'draft',
      system: 'system',
    });
    expect(result.credits).toBe(price);

    const log = await moves(tenantId);
    const refId = log.find((m) => m.reason === 'usage:M2')?.refId;
    expect(refId).toMatch(/^M2:concept_note_draft:[0-9a-fA-F-]{36}$/);
    expect(log).toEqual([
      expect.objectContaining({ reason: 'usage:M2', delta: -price, refId }),
      expect.objectContaining({ reason: 'settle:M2', delta: 0, refId }),
    ]);

    await backdate(tenantId, refId!);
    const run = await reconcileAiReservations({ ...WINDOW(), modules: ['M2'], apply: true, genericSettleFloor: TEST_GENERIC_FLOOR });
    expect(run.orphans.map((o) => o.refId)).not.toContain(refId);
    expect(await balance(tenantId)).toBe(10 - price);
  });

  test('a crashed generic M2 reservation is refunded once; a second run refunds nothing and writes nothing', async () => {
    if (!ready) return;
    const price = aiCreditEntry('M2', 'concept_note_draft')!.credits;
    const tenantId = await makeTenant('m2-crash', 10);
    const refId = `M2:concept_note_draft:${randomUUID()}`;
    await withTenant(tenantId, async (tx) => {
      await llm.lockTenantCredits(tx, tenantId);
      expect(await llm.reserveAiAction(tx, { tenantId, module: 'M2', purpose: 'concept_note_draft', refId })).toBe(true);
    });
    // The process dies here: no refund, no settle.
    await backdate(tenantId, refId);
    expect(await balance(tenantId)).toBe(10 - price);

    const first = await reconcileAiReservations({ ...WINDOW(), modules: ['M2'], apply: true, genericSettleFloor: TEST_GENERIC_FLOOR });
    expect(first.orphans.map((o) => o.refId)).toContain(refId);
    expect(first.failed).toBe(0);
    expect(await balance(tenantId)).toBe(10);
    expect(await moves(tenantId)).toEqual([
      expect.objectContaining({ reason: 'usage:M2', delta: -price, refId }),
      expect.objectContaining({ reason: 'refund:M2', delta: price, refId }),
    ]);

    const second = await reconcileAiReservations({ ...WINDOW(), modules: ['M2'], apply: true, genericSettleFloor: TEST_GENERIC_FLOOR });
    expect(second.orphans.map((o) => o.refId)).not.toContain(refId);
    expect(await balance(tenantId)).toBe(10);
    expect((await moves(tenantId)).length).toBe(2);
  });

  test('with the production floor, an open M2 debit from before it is not a candidate, one at it is (NG-532)', async () => {
    if (!ready) return;
    const floor = GENERIC_SETTLE_FLOOR!;
    const tenantId = await makeTenant('m2-floor', 10);
    const openDebitAt = async (createdAt: Date) => {
      const refId = `M2:concept_note_draft:${randomUUID()}`;
      await admin!.creditLedger.create({ data: { tenantId, delta: -1, reason: 'usage:M2', refId, createdAt } });
      return refId;
    };
    const beforeFloor = await openDebitAt(new Date(floor.getTime() - 1));
    const atFloor = await openDebitAt(floor);
    const window = { since: floor, before: new Date(Date.now() - MIN_IN_FLIGHT_MINUTES * MIN - 1000) };

    // No injected floor: this is the constant the CLI uses.
    const dry = await reconcileAiReservations({ ...window, modules: ['M2'], apply: false });
    const found = dry.orphans.map((o) => o.refId);
    expect(found).toContain(atFloor);
    expect(found).not.toContain(beforeFloor);
    await expect(
      reconcileAiReservations({ ...window, since: new Date(floor.getTime() - 1), modules: ['M2'], apply: false }),
    ).rejects.toThrow(/before the settle marker of M2/);
  });
});
