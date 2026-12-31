import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { assertAppOwnerRole, skipOrFailInCi } from './helpers/live-db-role';
import { databaseReachable } from './helpers/database-availability';

/**
 * NG-679 (B-1, B-2, O-3) — two requests with the same client key, in the same tenant, sent at the
 * same time, but with different roles or different deals.
 *
 * Before the fix the deal check (role `client_pipeline_read`, deal of this tenant) ran inside the
 * shared run, after the second request had joined it. So:
 *  - B-1: a request whose role may not read the deal joined an allowed run and received its brief,
 *    deal context included;
 *  - B-2: an allowed request joined a run that the unauthorized request had started and received
 *    that request's `ForbiddenRoleError`.
 * After the fix every request checks its own role and deal first; a refused request never joins a
 * run. A request with the same key but a different deal is refused (REQUEST_IN_PROGRESS) before the
 * model, so it is not answered with the other deal's brief and no second paid run starts.
 *
 * The RBAC table grants `edit_proposal` and `client_pipeline_read` to the same roles today, so no
 * real role reaches the deal check without it. The refusal of `client_pipeline_read` is therefore
 * simulated with a per-request flag on the scope; everything else (the deal lookup, the run, the
 * model, the credit ledger) runs for real against the worktree database.
 */

const SUITE = 'm9 brief concurrent roles live test';
const reachable = await databaseReachable();
if (reachable) await assertAppOwnerRole(prisma, SUITE);
else skipOrFailInCi(SUITE, 'Postgres is unreachable (`pnpm db:setup` on the worktree database)');

type TestScope = { tenantId: string; userId: string; role: string; noPipeline: boolean };

const h = vi.hoisted(() => ({
  /** Scopes handed to the next requireTenantAction calls, in call order. */
  scopes: [] as TestScope[],
  calls: 0,
  generateText: vi.fn(async (_opts: { tenantId: string }) => '### brief'),
}));

vi.mock('@/lib/tenant', async (orig) => {
  const actual = await orig<typeof import('@/lib/tenant')>();
  return {
    ...actual,
    requireTenantAction: async () => {
      const scope = h.scopes.shift();
      if (!scope) throw new Error('test: no scope queued for this request');
      return scope;
    },
    assertTenantActionRole: (scope: TestScope, action: Parameters<typeof actual.assertTenantActionRole>[1]) => {
      if (action === 'client_pipeline_read' && scope.noPipeline) throw new actual.ForbiddenRoleError(action);
      actual.assertTenantActionRole(scope, action);
    },
  };
});
vi.mock('@/lib/modules/access', () => ({ assertModuleAccess: async () => undefined }));
vi.mock('@/lib/calendar/sync', () => ({ syncMeetingBriefToCalendar: async () => undefined }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@/lib/llm', async (orig) => {
  const actual = await orig<typeof import('@/lib/llm')>();
  return { ...actual, generateCompletion: async (opts: { tenantId: string }) => ({ text: await h.generateText(opts) }) };
});

const { generateMeetingBrief } = await import('@/modules/m9/server/actions');
const llm = await import('@/lib/llm');

const RUN = `ng679r-${Date.now()}`;
const PARTNER = `${RUN}-partner`;
const GRANT = 1000;

/** Fake model: counts the call, waits so the requests overlap, books its price like generateText. */
h.generateText.mockImplementation(async (opts: { tenantId: string }) => {
  h.calls += 1;
  await new Promise((resolve) => setTimeout(resolve, 250));
  await prisma.$transaction(async (tx) => {
    await llm.lockTenantCredits(tx, opts.tenantId);
    await llm.reserveAiAction(tx, { tenantId: opts.tenantId, module: 'M9', purpose: 'meeting_brief', refId: randomUUID() });
  });
  return '### brief';
});

const scope = (tenantId: string, noPipeline = false): TestScope => ({
  tenantId,
  userId: 'user-ng679-roles',
  role: 'WRITER',
  noPipeline,
});

const request = (interactionId: string, dealId?: string) => ({
  interactionId,
  partnerName: PARTNER,
  callTopic: 'NG-679 roles topic',
  meetingScheduledAt: new Date('2026-10-24T12:00:00.000Z'),
  dealId,
});

const debitsOf = (tenantId: string) =>
  prisma.creditLedger.count({ where: { tenantId, reason: 'usage:M9', delta: { lt: 0 } } });

const created: string[] = [];

async function makeTenant(label: string): Promise<string> {
  const tenant = await prisma.tenant.create({
    data: { name: `Tenant ${label} ${RUN}`, slug: `${RUN}-${label}`, country: 'TR', orgType: 'SME' },
  });
  created.push(tenant.id);
  await prisma.creditLedger.create({
    data: { tenantId: tenant.id, delta: GRANT, reason: 'purchase', refId: `${RUN}-${label}-grant` },
  });
  return tenant.id;
}

async function makeDeal(tenantId: string, title: string): Promise<string> {
  const org = await prisma.leadOrganization.create({ data: { tenantId, name: `${title} org` } });
  const deal = await prisma.deal.create({ data: { tenantId, organizationId: org.id, title } });
  return deal.id;
}

type BriefResult = Awaited<ReturnType<typeof generateMeetingBrief>>;

/**
 * Both requests do their own access checks (database reads) before they reach the run key, so either one
 * may take it first. Which one wins is not part of the contract; that exactly one is served and the other
 * is refused without a brief is.
 */
function expectOneServedOneRefused(first: BriefResult, second: BriefResult) {
  expect([first.success, second.success].sort()).toEqual([false, true]);
  const refused = first.success ? second : first;
  expect(refused.brief).toBeNull();
  expect(refused.success ? '' : refused.error).toBe('REQUEST_IN_PROGRESS');
}

describe.skipIf(!reachable)('MeetingBrief: concurrent requests with different roles or deals', () => {
  let tenantA = '';
  let dealA = '';
  let dealA2 = '';

  beforeAll(async () => {
    tenantA = await makeTenant('a');
    dealA = await makeDeal(tenantA, `${RUN}-deal-1`);
    dealA2 = await makeDeal(tenantA, `${RUN}-deal-2`);
  });

  afterAll(async () => {
    if (!reachable || created.length === 0) return;
    await prisma.meetingBrief.deleteMany({ where: { tenantId: { in: created } } });
    await prisma.deal.deleteMany({ where: { tenantId: { in: created } } });
    await prisma.leadOrganization.deleteMany({ where: { tenantId: { in: created } } });
    await prisma.creditLedger.deleteMany({ where: { tenantId: { in: created } } });
    await prisma.tenant.deleteMany({ where: { id: { in: created } } });
  });

  it('(a) same key, different deal, concurrent: one model call and one credit; the other is refused before the model', async () => {
    const KEY = `int-${RUN}-a`;
    h.calls = 0;
    const before = await debitsOf(tenantA);
    h.scopes.push(scope(tenantA), scope(tenantA));

    const [first, second] = await Promise.all([
      generateMeetingBrief(request(KEY, dealA)),
      generateMeetingBrief(request(KEY, dealA2)),
    ]);

    const debits = (await debitsOf(tenantA)) - before;
    console.info(
      `[NG-679] (a) different deal: model calls=${h.calls} debits=${debits} ` +
        `results=${first.success}/${second.success} errors=${first.success ? '-' : first.error}/${second.success ? '-' : second.error}`,
    );
    expectOneServedOneRefused(first, second);
    expect(h.calls).toBe(1);
    expect(debits).toBe(1);
  });

  it('(b) unauthorized request first, authorized second: the refusal stays with its request, the authorized one is served', async () => {
    const KEY = `int-${RUN}-b`;
    const tenantB = await makeTenant('b');
    const dealB = await makeDeal(tenantB, `${RUN}-deal-b`);
    h.calls = 0;
    const before = await debitsOf(tenantB);
    h.scopes.push(scope(tenantB, true), scope(tenantB));

    const [refused, served] = await Promise.allSettled([
      generateMeetingBrief(request(KEY, dealB)),
      generateMeetingBrief(request(KEY, dealB)),
    ]);

    const debits = (await debitsOf(tenantB)) - before;
    console.info(
      `[NG-679] (b) unauthorized first: model calls=${h.calls} debits=${debits} ` +
        `refused=${refused.status} served=${served.status}`,
    );
    expect(refused.status).toBe('rejected');
    expect(refused.status === 'rejected' ? (refused.reason as Error).name : '').toBe('ForbiddenRoleError');
    expect(served.status).toBe('fulfilled');
    expect(served.status === 'fulfilled' ? served.value.success : false).toBe(true);
    expect(h.calls).toBe(1);
    expect(debits).toBe(1);
  });

  it('(c) authorized request first, unauthorized second: the unauthorized request gets no brief and no deal context', async () => {
    const KEY = `int-${RUN}-c`;
    const tenantC = await makeTenant('c');
    const dealC = await makeDeal(tenantC, `${RUN}-deal-c`);
    h.calls = 0;
    const before = await debitsOf(tenantC);
    h.scopes.push(scope(tenantC), scope(tenantC, true));

    const [served, refused] = await Promise.allSettled([
      generateMeetingBrief(request(KEY, dealC)),
      generateMeetingBrief(request(KEY, dealC)),
    ]);

    const debits = (await debitsOf(tenantC)) - before;
    console.info(
      `[NG-679] (c) authorized first: model calls=${h.calls} debits=${debits} ` +
        `served=${served.status} refused=${refused.status}`,
    );
    expect(served.status).toBe('fulfilled');
    expect(served.status === 'fulfilled' ? served.value.success : false).toBe(true);
    expect(refused.status).toBe('rejected');
    expect(refused.status === 'rejected' ? (refused.reason as Error).name : '').toBe('ForbiddenRoleError');
    expect(h.calls).toBe(1);
    expect(debits).toBe(1);
  });

  // NG-679 (fingerprint): the run is shared only when every input that shapes the brief is the same.
  // Same key, same deal, but a different partner, topic or meeting time is another brief: refused
  // before the model, so it is not answered with the first brief and no second paid run starts.
  it.each([
    ['partner', 'partnerName', { partnerName: `${PARTNER}-other` }],
    ['topic', 'callTopic', { callTopic: 'NG-679 another topic' }],
    ['time', 'meetingScheduledAt', { meetingScheduledAt: new Date('2026-10-25T09:00:00.000Z') }],
    ['notime', 'meetingScheduledAt (null)', { meetingScheduledAt: undefined }],
    ['tz', 'meetingScheduledTz', { meetingScheduledTz: 'Europe/Istanbul' }],
  ])('(d) same key and deal, different %s, concurrent: one model call and one credit; the other is refused', async (tag, _label, override) => {
    const KEY = `int-${RUN}-d-${tag}`;
    const tenantD = await makeTenant(`d-${tag}`);
    const dealD = await makeDeal(tenantD, `${RUN}-deal-d`);
    h.calls = 0;
    const before = await debitsOf(tenantD);
    h.scopes.push(scope(tenantD), scope(tenantD));

    const [first, second] = await Promise.all([
      generateMeetingBrief(request(KEY, dealD)),
      generateMeetingBrief({ ...request(KEY, dealD), ...override }),
    ]);

    const debits = (await debitsOf(tenantD)) - before;
    console.info(
      `[NG-679] (d) ${_label}: model calls=${h.calls} debits=${debits} ` +
        `results=${first.success}/${second.success} errors=${first.success ? '-' : first.error}/${second.success ? '-' : second.error}`,
    );
    expectOneServedOneRefused(first, second);
    expect(h.calls).toBe(1);
    expect(debits).toBe(1);
  });

  it('(e) same key, same deal, identical input, concurrent: both get the one brief; one model call, one credit', async () => {
    const KEY = `int-${RUN}-e`;
    const tenantE = await makeTenant('e');
    const dealE = await makeDeal(tenantE, `${RUN}-deal-e`);
    h.calls = 0;
    const before = await debitsOf(tenantE);
    h.scopes.push(scope(tenantE), scope(tenantE));

    const [first, second] = await Promise.all([
      generateMeetingBrief(request(KEY, dealE)),
      generateMeetingBrief(request(KEY, dealE)),
    ]);

    const debits = (await debitsOf(tenantE)) - before;
    console.info(`[NG-679] (e) identical input: model calls=${h.calls} debits=${debits} results=${first.success}/${second.success}`);
    if (!first.success || !second.success) throw new Error('(e): both identical requests must succeed');
    expect(second.brief.id).toBe(first.brief.id);
    expect(h.calls).toBe(1);
    expect(debits).toBe(1);
  });
});
