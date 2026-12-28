/**
 * NG-639 — against the real database: the NexaGrant plan gate and the K1 alert life cycle.
 *
 *   - a tenant whose registration trial is over is refused; the admin's internal Ultra
 *     (`assignInternalPlan`, the real writer) opens call and partner search for it over the
 *     RLS-subject role, and taking the plan back closes them again; the monthly AI writing
 *     count follows the same plan;
 *   - a K1 source that failed leaves its alert open, and the next run in which it answers closes
 *     that alert and no other.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbClient, prisma, withTenantOn } from '@/lib/db';
import { assignInternalPlan } from '@/lib/billing/internal-plan';
import { ngFeatureGate } from '@/lib/billing/nexagrant/gate';
import { assertNgAiQuota, NgPlanLimitError, readNgUsage } from '@/lib/billing/nexagrant/usage';
import { adapterError, adapterOk, type BaseTopic } from '@/lib/adapters/schemas/common';
import { createAdapterAlert } from '@/lib/adapters/alerts';
import { syncK1Topics } from '@/lib/jobs/tasks/k1-daily-calls';
import { suiteHasDatabase } from './helpers/database-availability';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl } from './helpers/live-db-role';
import { requireId } from './helpers/teardown-guard';

const SUITE = 'ng639-platform-plan-gate.live';
const HAS_DB = await suiteHasDatabase(SUITE);
const rlsUrl = requireRlsTestUrl(envValue('DATABASE_URL_RLS_TEST'), SUITE);
const rls = HAS_DB && rlsUrl ? createDbClient(rlsUrl) : undefined;
if (rls) await assertRlsSubjectRole(rls, SUITE);

const RUN = `ng639-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const DAY = 86_400_000;

describe.skipIf(!rls)('internal Ultra behind the NexaGrant gate (live)', () => {
  const tenantId = `${RUN}-t`;

  beforeAll(async () => {
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId, country: 'TR', orgType: 'SME' } });
    await prisma.moduleState.create({ data: { tenantId, moduleId: 'M1', status: 'ON' } });
    await prisma.ngSubscription.create({
      data: {
        tenantId,
        planId: 'ng-pro',
        status: 'TRIALING',
        provider: 'ng-trial',
        trialSegment: 'default',
        trialStartedAt: new Date(Date.now() - 15 * DAY),
        trialEndsAt: new Date(Date.now() - DAY),
        trialEndPlanId: 'ng-free',
      },
    });
  });

  afterAll(async () => {
    const id = requireId(tenantId, 'tenantId');
    await prisma.planAssignment.deleteMany({ where: { tenantId: id } });
    await prisma.subscription.deleteMany({ where: { tenantId: id } });
    await prisma.ngSubscription.deleteMany({ where: { tenantId: id } });
    await prisma.moduleState.deleteMany({ where: { tenantId: id } });
    await prisma.auditEvent.deleteMany({ where: { tenantId: id } });
    await prisma.tenant.deleteMany({ where: { id } });
    await rls?.$disconnect();
  });

  const gates = () =>
    withTenantOn(rls!, tenantId, async (tx) => {
      const owner = { tenantId, role: 'TENANT_OWNER' as const };
      const calls = await ngFeatureGate(tx, owner, 'search_calls', 'call_search');
      const partners = await ngFeatureGate(tx, owner, 'view_partner_search', 'partner_search');
      return [calls.allowed, partners.allowed];
    });

  // NG-657: the screen's call list (call_search) is open on the free tier too; partner search stays
  // refused there and returns with an internal Ultra.
  it('call list open on every tier, partner search refused without a plan and open on internal Ultra, refused after it is taken back', async () => {
    expect(await gates()).toEqual([true, false]);
    await assignInternalPlan(tenantId, 'ultra', null, 'ng639 live test');
    expect(await gates()).toEqual([true, true]);
    await assignInternalPlan(tenantId, 'basic', null, 'ng639 live test');
    expect(await gates()).toEqual([true, false]);
    await assignInternalPlan(tenantId, 'free', null, 'ng639 live test');
    expect(await gates()).toEqual([true, false]);
  });

  it('AI writing: refused without a plan, not counted on internal Basic and Ultra, refused after it is taken back', async () => {
    const quota = () => withTenantOn(rls!, tenantId, (tx) => assertNgAiQuota(tx, tenantId)).catch((e: unknown) => e);
    const limit = async () =>
      (await withTenantOn(rls!, tenantId, (tx) => readNgUsage(tx, tenantId)))?.aiWritingMonthly.limit;
    expect(await quota()).toBeInstanceOf(NgPlanLimitError);
    expect(await limit()).toBe(0);
    for (const plan of ['basic', 'ultra'] as const) {
      await assignInternalPlan(tenantId, plan, null, 'ng639 live test');
      expect(await quota()).toBeUndefined();
      expect(await limit()).toBeNull();
    }
    await assignInternalPlan(tenantId, 'free', null, 'ng639 live test');
    expect(await quota()).toBeInstanceOf(NgPlanLimitError);
  });
});

describe.skipIf(!HAS_DB)('K1 source failure alert (live)', () => {
  // Source names of this run only, so no real alert of the database is touched.
  const down = `${RUN}-down`;
  const other = `${RUN}-other`;
  const dead = (source: string) => adapterError<BaseTopic>(source, 'timeout');
  const open = async (source: string) =>
    (await prisma.systemAlert.findMany({ where: { resolvedAt: null, source: { in: ['k1_daily_calls', `${source}_adapter`] } } }))
      .filter((a) => JSON.stringify(a.meta).includes(source))
      .map((a) => a.source)
      .sort();

  afterAll(async () => {
    for (const name of [down, other]) {
      const s = requireId(name, 'source');
      await prisma.systemAlert.deleteMany({ where: { source: `${s}_adapter` } });
      await prisma.systemAlert.deleteMany({ where: { source: 'k1_daily_calls', message: { contains: s } } });
    }
  });

  it('the run in which the source answers closes its alerts and leaves the other source alone', async () => {
    await createAdapterAlert(down, 'error', 'fetch failed', undefined, `${down}:fetch-failed`);
    await syncK1Topics([dead(down), dead(other)]);
    expect(await open(down)).toEqual(['k1_daily_calls', `${down}_adapter`]);
    expect(await open(other)).toEqual(['k1_daily_calls']);

    await syncK1Topics([adapterOk<BaseTopic>(down, []), dead(other)]);
    expect(await open(down)).toEqual([]);
    expect(await open(other)).toEqual(['k1_daily_calls']);
  });
});
