import type { PrismaClient } from '@prisma/client';
import { envValue } from './dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './live-db-role';
import { presentIds, requireId } from './teardown-guard';
import { createDbClient, withTenantOn, type TenantTx } from '@/lib/db';

/**
 * NG-577: the shared world of the outreach send tests. `rls` is `fabrika_app` (NOBYPASSRLS, asserted)
 * and does the work under test; `other` is a second fabrika_app client for a concurrent user; `admin`
 * seeds, observes and tears down.
 */

const DAY = 86_400_000;

export interface SeededSeries {
  seatId: string;
  seriesId: string;
  organizationId: string;
  opportunityId: string;
  /** Step ids by day. */
  step: Record<1 | 5 | 10 | 14, string>;
}

export interface OutreachSendWorld {
  admin: PrismaClient;
  rls: PrismaClient;
  other: PrismaClient;
  rlsUrl: string;
  runTenant: <T>(id: string, cb: (tx: TenantTx) => Promise<T>) => Promise<T>;
  tenant(label: string): Promise<{ tenantId: string; userId: string }>;
  /**
   * One INVITED seat with its four steps. `due` is the one day due now (later due dates first come
   * last: `order` shifts it); the days before it are DRAFTED, the days after it are in the future.
   */
  series(tenantId: string, label: string, opts?: { due?: 1 | 5 | 10; order?: number }): Promise<SeededSeries>;
  close(): Promise<void>;
}

export async function openOutreachSendWorld(
  suite: string,
  run: string,
): Promise<{ world: OutreachSendWorld } | { skipReason: string }> {
  const adminUrl = envValue('DATABASE_URL');
  const rlsUrl = requireRlsTestUrl(envValue('DATABASE_URL_RLS_TEST'), suite);
  if (!adminUrl) skipOrFailInCi(suite, 'DATABASE_URL is not set');
  if (!rlsUrl || !adminUrl) return { skipReason: 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:rls-role`.' };

  const rls = createDbClient(rlsUrl);
  const other = createDbClient(rlsUrl);
  const admin = createDbClient(adminUrl);
  try {
    await rls.$connect();
  } catch (e) {
    const skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(suite, skipReason);
    return { skipReason };
  }
  await assertRlsSubjectRole(rls, suite);

  const tenants: string[] = [];
  const users: string[] = [];

  const world: OutreachSendWorld = {
    admin,
    rls,
    other,
    rlsUrl,
    runTenant: (id, cb) => withTenantOn(rls, id, cb),
    async tenant(label) {
      const slug = `${run}-${label}`;
      // NG-577 B1: an explicit id that sorts after `demo-tenant`. `scripts/check-rls-live.ts` probes the
      // smallest tenant id; a cuid (starts with `c`) would sort before `demo-tenant` and get picked.
      // The root fix is NG-580; this only keeps this suite's tenants out of that probe.
      const t = await admin.tenant.create({ data: { id: slug, name: slug, slug, country: 'TR', kind: 'ORGANIZATION' }, select: { id: true } });
      tenants.push(t.id);
      const u = await admin.user.create({ data: { email: `${slug}@example.test`, name: slug }, select: { id: true } });
      users.push(u.id);
      await admin.subscription.create({ data: { tenantId: t.id, planId: 'pro', status: 'ACTIVE' } });
      await admin.moduleState.create({ data: { tenantId: t.id, moduleId: 'M8', status: 'ON' } });
      return { tenantId: t.id, userId: u.id };
    },
    async series(tenantId, label, opts = {}) {
      const due = opts.due ?? 1;
      const slug = `${run}-${label}`;
      const ws = await admin.workspace.create({ data: { tenantId, name: slug, slug } });
      const opp = await admin.opportunity.create({ data: { tenantId, workspaceId: ws.id, title: slug, stage: 'G0' } });
      const organizationId = `${slug}-org`;
      const seat = await admin.consortiumSeat.create({
        data: { tenantId, opportunityId: opp.id, roleKey: 'research', status: 'INVITED', organizationId },
        select: { id: true },
      });
      // `due` fell due an hour ago; `order` seconds keep the due order of several series fixed.
      const invitedAt = Date.now() - (due - 1) * DAY - 3_600_000 + (opts.order ?? 0) * 1000;
      const seriesId = `${slug}-series`;
      const days = [1, 5, 10, 14] as const;
      await admin.outreachStep.createMany({
        data: days.map((day) => ({
          id: `${slug}-d${day}`,
          tenantId,
          seatId: seat.id,
          organizationId,
          seriesId,
          day,
          dueAt: new Date(invitedAt + (day - 1) * DAY),
          ...(day < due ? { status: 'DRAFTED' as const, doneAt: new Date() } : {}),
        })),
      });
      return {
        seatId: seat.id,
        seriesId,
        organizationId,
        opportunityId: opp.id,
        step: { 1: `${slug}-d1`, 5: `${slug}-d5`, 10: `${slug}-d10`, 14: `${slug}-d14` },
      };
    },
    async close() {
      await admin.outreachStep.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } }).catch(() => {});
      await admin.auditEvent.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } }).catch(() => {});
      await admin.consortiumSeat.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } }).catch(() => {});
      await admin.moduleState.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } }).catch(() => {});
      await admin.subscription.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } }).catch(() => {});
      for (const id of presentIds(tenants)) await admin.tenant.delete({ where: { id: requireId(id, 'tenant') } }).catch(() => {});
      for (const id of presentIds(users)) await admin.user.delete({ where: { id: requireId(id, 'user') } }).catch(() => {});
      await Promise.all([rls, other, admin].map((c) => c.$disconnect().catch(() => {})));
    },
  };
  return { world };
}

/** Makes the claim of a step look `minutes` old, as after a crash nobody has swept yet. */
export async function ageClaim(admin: PrismaClient, stepId: string, minutes: number): Promise<void> {
  const at = new Date(Date.now() - minutes * 60_000);
  const n = await admin.$executeRaw`UPDATE "OutreachStep" SET "sendClaimedAt" = ${at} WHERE "id" = ${stepId}`;
  if (n !== 1) throw new Error(`ageClaim: ${n} rows for ${stepId}`);
}

/** A promise a test opens by hand. */
export function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
}
