import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { assertAppOwnerRole, skipOrFailInCi } from './helpers/live-db-role';
import { databaseReachable } from './helpers/database-availability';

/**
 * NG-679 (S-B) — two identical `generateMeetingBrief` requests in the same tenant with the same
 * client key, sent at the same time.
 *
 * Both requests pass the "does a brief for this key exist?" read before either writes, so both
 * call the model and both debit a credit. Only the row write is unique: one of the two briefs
 * is then refused, after it was already paid for. The test counts model calls and `usage:M9`
 * debits in CreditLedger over the real database.
 *
 * The model is a fake: it waits (so the two requests overlap) and books its price with the real
 * `lockTenantCredits` + `reserveAiAction` pair that `generateText` uses. No provider is called.
 */

const SUITE = 'm9 brief double debit live test';
const reachable = await databaseReachable();
if (reachable) await assertAppOwnerRole(prisma, SUITE);
else skipOrFailInCi(SUITE, 'Postgres is unreachable (`pnpm db:setup` on the worktree database)');

const h = vi.hoisted(() => ({
  tenantId: '',
  calls: 0,
  generateText: vi.fn(async (_opts: { tenantId: string }) => '### brief'),
}));

vi.mock('@/lib/tenant', () => ({
  requireTenantAction: async () => ({ tenantId: h.tenantId, userId: 'user-ng679' }),
}));
vi.mock('@/lib/modules/access', () => ({ assertModuleAccess: async () => undefined }));
vi.mock('@/lib/calendar/sync', () => ({ syncMeetingBriefToCalendar: async () => undefined }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@/lib/llm', async (orig) => {
  const actual = await orig<typeof import('@/lib/llm')>();
  return { ...actual, generateCompletion: async (opts: { tenantId: string }) => ({ text: await h.generateText(opts) }) };
});

const { generateMeetingBrief } = await import('@/modules/m9/server/actions');
const llm = await import('@/lib/llm');

const RUN = `ng679-${Date.now()}`;
const PARTNER = `${RUN}-partner`;
const GRANT = 1000;

/** Fake model: counts the call, waits so concurrent requests overlap, books its price like generateText. */
h.generateText.mockImplementation(async (opts: { tenantId: string }) => {
  h.calls += 1;
  await new Promise((resolve) => setTimeout(resolve, 250));
  await prisma.$transaction(async (tx) => {
    await llm.lockTenantCredits(tx, opts.tenantId);
    await llm.reserveAiAction(tx, {
      tenantId: opts.tenantId,
      module: 'M9',
      purpose: 'meeting_brief',
      refId: randomUUID(),
    });
  });
  return '### brief';
});

const request = (interactionId: string) => ({
  interactionId,
  partnerName: PARTNER,
  callTopic: 'NG-679 topic',
  meetingScheduledAt: new Date('2026-10-24T12:00:00.000Z'),
});

const m9Debits = () =>
  prisma.creditLedger.count({
    where: { tenantId: h.tenantId, reason: 'usage:M9', delta: { lt: 0 } },
  });

describe.skipIf(!reachable)('MeetingBrief: concurrent identical requests cost one model call and one credit', () => {
  beforeAll(async () => {
    const tenant = await prisma.tenant.create({
      data: { name: `Tenant ${RUN}`, slug: RUN, country: 'TR', orgType: 'SME' },
    });
    h.tenantId = tenant.id;
    await prisma.creditLedger.create({
      data: { tenantId: h.tenantId, delta: GRANT, reason: 'purchase', refId: `${RUN}-grant` },
    });
  });

  afterAll(async () => {
    if (!h.tenantId) return;
    await prisma.meetingBrief.deleteMany({ where: { tenantId: h.tenantId } });
    await prisma.creditLedger.deleteMany({ where: { tenantId: h.tenantId } });
    await prisma.tenant.delete({ where: { id: h.tenantId } });
  });

  it('two simultaneous requests with the same key make one model call and debit one credit', async () => {
    const key = `int-${RUN}-same`;
    h.calls = 0;
    const before = await m9Debits();

    const [a, b] = await Promise.all([generateMeetingBrief(request(key)), generateMeetingBrief(request(key))]);

    const calls = h.calls;
    const debits = (await m9Debits()) - before;
    const rows = await prisma.meetingBrief.count({ where: { tenantId: h.tenantId, partnerName: PARTNER } });
    console.info(
      `[NG-679] simultaneous: model calls=${calls} debits=${debits} rows=${rows} ` +
        `results=${a.success}/${b.success} errors=${a.success ? '-' : a.error}/${b.success ? '-' : b.error}`,
    );

    expect(calls).toBe(1);
    expect(debits).toBe(1);
    expect(a.success || b.success).toBe(true);
  });

  it('a deliberate second request after the first finished still regenerates and updates the same row', async () => {
    const key = `int-${RUN}-again`;
    h.calls = 0;
    const first = await generateMeetingBrief(request(key));
    const second = await generateMeetingBrief(request(key));

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(h.calls).toBe(2);
    const rows = await prisma.meetingBrief.count({
      where: { tenantId: h.tenantId, interactionId: { endsWith: `:${key}` } },
    });
    expect(rows).toBe(1);
  });
});
