import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-692 — a meeting brief that cannot be saved must not cost a credit.
 *
 * The real `generateMeetingBrief` and the real `src/lib/llm.ts` over a real database, as the RLS
 * subject role. Only the provider's `fetch` is replaced. The save fails for real: Postgres refuses a
 * text value with a NUL byte, so `partnerName` with one makes the `MeetingBrief` insert fail after
 * the model has answered. Ledger write faults (refund, settle) are injected at `creditLedger.create`.
 */

const SUITE = 'm9-brief-save-failure-refund.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng692-${Date.now().toString(36)}`;
const GRANT = 10;

const state = vi.hoisted(() => ({
  rls: undefined as PrismaClient | undefined,
  tenantId: '',
  requests: 0,
  /** Ledger rows whose reason starts with this are refused by the "database". */
  refuseLedger: '' as '' | 'refund:' | 'settle:',
}));

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get: (target, prop) => (prop === 'ANTHROPIC_API_KEY' ? 'test-key' : Reflect.get(target, prop)),
    }),
  };
});

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  type Callback = Parameters<typeof actual.withTenant>[1];
  type Tx = Parameters<Callback>[0];
  const faulty = (tx: Tx): Tx =>
    new Proxy(tx, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== 'creditLedger') return value;
        return new Proxy(value as Tx['creditLedger'], {
          get(ledger, method) {
            if (method !== 'create') return Reflect.get(ledger, method);
            return async (args: { data: { reason: string } }) => {
              if (state.refuseLedger && args.data.reason.startsWith(state.refuseLedger)) {
                throw new Error(`test: ledger refused ${args.data.reason}`);
              }
              return (ledger.create as unknown as (a: unknown) => Promise<unknown>)(args);
            };
          },
        });
      },
    });
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Callback) =>
      actual.withTenantOn(state.rls!, tenantId, (tx) => cb(faulty(tx))),
  };
});

vi.mock('@/lib/tenant', () => ({
  requireTenantAction: async () => ({ tenantId: state.tenantId, userId: `user-${state.tenantId}` }),
}));
vi.mock('@/lib/modules/access', () => ({ assertModuleAccess: async () => undefined }));
vi.mock('@/lib/calendar/sync', () => ({ syncMeetingBriefToCalendar: async () => undefined }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

const { createDbClient } = await import('@/lib/db');
const llm = await import('@/lib/llm');
const { refundOrphanReservation, findOrphanReservations } = await import('@/lib/ai-reservation-reconcile');
const { generateMeetingBrief } = await import('@/modules/m9/server/actions');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const alertIds: string[] = [];

const UNSAVABLE = 'Partner\u0000';
const request = (interactionId: string, partnerName = 'Partner') => ({
  interactionId,
  partnerName,
  callTopic: 'NG-692 topic',
  meetingScheduledAt: new Date('2026-10-24T12:00:00.000Z'),
});

/** The tenant's M9 ledger rows, oldest first, and its balance. */
async function ledger(label: string) {
  const rows = await admin!.creditLedger.findMany({
    where: { tenantId: state.tenantId },
    orderBy: { createdAt: 'asc' },
    select: { delta: true, reason: true, refId: true },
  });
  const m9 = rows.filter((r) => r.reason.endsWith(':M9'));
  const balance = rows.reduce((sum, r) => sum + r.delta, 0);
  console.info(`[NG-692] ${label}: balance ${GRANT} -> ${balance}\n` + rows.map((r) => `  ${String(r.delta).padStart(3)}  ${r.reason}  ${r.refId ?? '-'}`).join('\n'));
  // What the billing page subtracts from the plan's monthly credits.
  const used = await admin!.$transaction((tx) => llm.creditsUsedSince(tx, state.tenantId, new Date(Date.now() - 60_000)));
  expect(used).toBe(GRANT - balance);
  return { m9, balance, reasons: m9.map((r) => r.reason) };
}

const usageRows = () =>
  admin!.aiUsageLog.findMany({
    where: { tenantId: state.tenantId, module: 'M9' },
    select: { inputTokens: true, outputTokens: true, credits: true, refId: true },
  });
const briefCount = () => admin!.meetingBrief.count({ where: { tenantId: state.tenantId } });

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
  vi.stubGlobal('fetch', async () => {
    state.requests += 1;
    await new Promise((resolve) => setTimeout(resolve, 150));
    return new Response(
      JSON.stringify({
        content: [{ type: 'text', text: '### generated brief' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1000, output_tokens: 500 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
  ready = true;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (admin) {
    await admin.aiUsageLog.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } }).catch(() => {});
    for (const id of presentIds(tenants)) await admin.tenant.delete({ where: { id } }).catch(() => {});
    await admin.systemAlert.deleteMany({ where: { id: { in: presentIds(alertIds) } } }).catch(() => {});
  }
  await Promise.all([state.rls, admin].map((c) => c?.$disconnect().catch(() => {})));
});

describe('a meeting brief that cannot be saved costs no credit (NG-692)', () => {
  beforeAll(() => {
    if (!ready) skipOrFailInCi(SUITE, skipReason || 'live database not ready');
  });

  beforeEach(async (ctx) => {
    if (!ready) return ctx.skip();
    state.refuseLedger = '';
    state.requests = 0;
    const key = `${RUN}-${tenants.length}`;
    const tenant = await admin!.tenant.create({
      data: { name: key, slug: key, country: 'TR', kind: 'ORGANIZATION' },
      select: { id: true },
    });
    tenants.push(tenant.id);
    state.tenantId = tenant.id;
    await admin!.creditLedger.create({ data: { tenantId: tenant.id, delta: GRANT, reason: 'purchase' } });
  });

  test('the save fails after the model answered: the debit is refunded once, the usage row stays', async () => {
    const result = await generateMeetingBrief(request('fail', UNSAVABLE));
    const after = await ledger('save failed');

    expect(state.requests).toBe(1);
    expect(await briefCount()).toBe(0);
    expect(after.balance).toBe(GRANT);
    expect(after.reasons).toEqual(['usage:M9', 'refund:M9']);
    expect(after.m9[1]!.refId).toBe(after.m9[0]!.refId);
    expect(result).toEqual({ success: false, brief: null, error: 'BRIEF_NOT_PERSISTED', creditReturned: true });
    // The provider was called: what it really used stays on record.
    expect(await usageRows()).toEqual([
      { inputTokens: 1000, outputTokens: 500, credits: 1, refId: after.m9[0]!.refId },
    ]);
  });

  test('a saved brief is charged exactly once and its reservation is settled', async () => {
    const result = await generateMeetingBrief(request('ok'));
    const after = await ledger('saved');

    expect(result).toMatchObject({ success: true, aiGenerated: true });
    expect(await briefCount()).toBe(1);
    expect(after.balance).toBe(GRANT - 1);
    expect(after.reasons).toEqual(['usage:M9', 'settle:M9']);
  });

  test('a failed save, then the user tries again: one credit for the one brief delivered', async () => {
    expect(await generateMeetingBrief(request('retry', UNSAVABLE))).toMatchObject({ success: false });
    expect(await generateMeetingBrief(request('retry'))).toMatchObject({ success: true });
    const after = await ledger('failed, then retried');

    expect(await briefCount()).toBe(1);
    expect(after.balance).toBe(GRANT - 1);
    expect(after.reasons).toEqual(['usage:M9', 'refund:M9', 'usage:M9', 'settle:M9']);
  });

  test('two identical requests at once, the save fails: one model call, one debit, one refund', async () => {
    const [a, b] = await Promise.all([
      generateMeetingBrief(request('pair', UNSAVABLE)),
      generateMeetingBrief(request('pair', UNSAVABLE)),
    ]);
    const after = await ledger('two at once, save failed');

    expect(state.requests).toBe(1);
    expect(a).toEqual(b);
    expect(after.balance).toBe(GRANT);
    expect(after.reasons).toEqual(['usage:M9', 'refund:M9']);
  });

  test('the refund cannot be given twice, and a delivered brief cannot be refunded', async () => {
    await generateMeetingBrief(request('twice', UNSAVABLE));
    const refId = (await ledger('before a second refund')).m9[0]!.refId!;
    const call = { tenantId: state.tenantId, module: 'M9', purpose: 'meeting_brief' };
    await Promise.all([1, 2, 3].map(() => llm.refundUndeliveredCall(call, refId)));
    expect((await ledger('after three more refunds')).balance).toBe(GRANT);

    await generateMeetingBrief(request('delivered'));
    const delivered = (await ledger('delivered')).m9.find((r) => r.reason === 'settle:M9')!.refId!;
    expect(await llm.refundUndeliveredCall(call, delivered)).toBe(false);
    expect((await ledger('refund of a delivered brief refused')).balance).toBe(GRANT - 1);
  });

  test('the refund itself fails: the caller is told, an alert is opened, and the reconciler can still refund', async () => {
    state.refuseLedger = 'refund:';
    const result = await generateMeetingBrief(request('refund-fails', UNSAVABLE));
    const open = await ledger('refund failed');
    const refId = open.m9[0]!.refId!;
    const alerts = await admin!.systemAlert.findMany({
      where: { source: 'llm-refund', meta: { path: ['alertDedupeKey'], equals: `llm-refund:${refId}` } },
      select: { id: true },
    });
    alertIds.push(...alerts.map((a) => a.id));

    expect(result).toEqual({ success: false, brief: null, error: 'BRIEF_NOT_PERSISTED', creditReturned: false });
    expect(open.reasons).toEqual(['usage:M9']); // no settle marker: the reservation is still open
    expect(alerts).toHaveLength(1);

    state.refuseLedger = '';
    const debit = { tenantId: state.tenantId, module: 'M9', refId, createdAt: new Date() };
    const window = { since: new Date(Date.now() - 60_000), before: new Date(Date.now() + 60_000) };
    expect(findOrphanReservations([debit], [], window)).toHaveLength(1);
    expect(await refundOrphanReservation(debit)).toBe('refunded');
    expect(await refundOrphanReservation(debit)).toBe('already_closed');
    expect((await ledger('reconciled')).balance).toBe(GRANT);
  });

  test('the settle marker cannot be written: the brief is not saved either, and the credit goes back', async () => {
    state.refuseLedger = 'settle:';
    const result = await generateMeetingBrief(request('settle-fails'));
    const after = await ledger('settle failed');

    expect(result).toMatchObject({ success: false, creditReturned: true });
    expect(await briefCount()).toBe(0);
    expect(after.balance).toBe(GRANT);
    expect(after.reasons).toEqual(['usage:M9', 'refund:M9']);
  });
});
