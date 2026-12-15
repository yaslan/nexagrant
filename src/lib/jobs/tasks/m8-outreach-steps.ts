import { defineJob } from '../define';
import { prisma, withTenant, type TenantTx } from '@/lib/db';
import { outreachAutoSendEnabled } from '@/lib/env';
import { errorMessage } from '@/lib/errors';
import { recordAlert } from '@/lib/observability/system-alert';
import {
  runTenantOutreachSteps,
  type OutreachRunCounts,
  type OutreachSender,
} from '@/modules/m8/server/outreach-schedule';
import { checkModuleAccessForTenant, type ModuleAccessResult } from '@/lib/modules/tenant-access';
import type { SessionViewer } from '@/lib/modules/state-machine';

type TenantRunner = <T>(tenantId: string, callback: (tx: TenantTx) => Promise<T>) => Promise<T>;

/**
 * NG-557 (K-0022 = A): the job acts for a tenant only while M8 is `ON` and in plan. It has no
 * user, so the viewer is a non-staff, non-manager role: `PILOT` (managers' audience) and `DEV`
 * stay closed to it, and only a tenant-wide `ON` module lets the job draft or send.
 */
const JOB_VIEWER: SessionViewer = { role: 'SYSTEM', isPlatformAdmin: false };

const TENANT_PAGE = 500;

export interface OutreachStepsResult extends OutreachRunCounts {
  tenants: number;
  /** Tenants whose M8 is not open to the job: left untouched, their pending steps kept. */
  tenantsSkipped: number;
  tenantsFailed: number;
  autoSend: boolean;
  errors: string[];
}

/**
 * One run over every live tenant (or `tenantIds`): each tenant's due follow-up steps in one
 * transaction under its own scope. A tenant whose M8 is closed is skipped before any read or write
 * (its PENDING steps stay PENDING, so they resume once M8 is open). A tenant that fails is counted;
 * it does not stop the others.
 *
 * `send` is not passed by the job: the seat stores no recipient address, so even with
 * OUTREACH_AUTO_SEND_ENABLED on, every step is drafted (outreach-schedule.ts).
 */
export async function runOutreachSteps(options: {
  now?: Date;
  autoSend?: boolean;
  send?: OutreachSender;
  runTenant?: TenantRunner;
  tenantIds?: readonly string[];
  moduleAccess?: (tenantId: string) => Promise<Pick<ModuleAccessResult, 'allowed'>>;
} = {}): Promise<OutreachStepsResult> {
  const now = options.now ?? new Date();
  const autoSend = options.autoSend ?? outreachAutoSendEnabled();
  const runTenant: TenantRunner = options.runTenant ?? ((id, cb) => withTenant(id, cb));
  const moduleAccess = options.moduleAccess ?? ((id) => checkModuleAccessForTenant(id, 'M8', JOB_VIEWER));
  const out: OutreachStepsResult = {
    tenants: 0, tenantsSkipped: 0, tenantsFailed: 0, drafted: 0, sent: 0, closed: 0, cancelled: 0, autoSend, errors: [],
  };

  // `Tenant` carries no tenant_isolation policy (prisma/rls.sql), so the list is readable here;
  // every step and seat is read under the tenant's own scope.
  let cursor = '';
  for (;;) {
    const tenants = await prisma.tenant.findMany({
      where: { deletedAt: null, id: options.tenantIds ? { in: [...options.tenantIds], gt: cursor } : { gt: cursor } },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: TENANT_PAGE,
    });
    for (const { id: tenantId } of tenants) {
      out.tenants++;
      try {
        // The gate reads ModuleState and the plan; a closed tenant gets no read or write below.
        const access = await moduleAccess(tenantId);
        if (!access.allowed) {
          out.tenantsSkipped++;
          continue;
        }
        const c = await runTenant(tenantId, (tx) =>
          runTenantOutreachSteps(tx, { tenantId, now, autoSend, ...(options.send ? { send: options.send } : {}) }),
        );
        out.drafted += c.drafted;
        out.sent += c.sent;
        out.closed += c.closed;
        out.cancelled += c.cancelled;
      } catch (error) {
        out.tenantsFailed++;
        out.errors.push(errorMessage(error));
      }
    }
    if (tenants.length < TENANT_PAGE) break;
    cursor = tenants[tenants.length - 1]!.id;
  }
  return out;
}

/**
 * m8-outreach-steps — hourly at :25 (NG-53, spec §6). Turns the due steps of seat-invitation
 * follow-up calendars into drafts, closes unanswered series on day 14, and cancels the rest of a
 * series whose seat was answered. Runs on the tick's time, so a retried run draws the same line;
 * every write is conditional on PENDING, so a rerun writes nothing twice.
 */
export const m8OutreachStepsTask = defineJob('m8-outreach-steps', async ({ tick }) => {
  const r = await runOutreachSteps({ now: tick ?? new Date() });
  if (r.tenantsFailed > 0) {
    await recordAlert({
      level: 'warn',
      source: 'm8-outreach-steps',
      message: `${r.tenantsFailed} of ${r.tenants} tenants failed`,
      meta: { tenantsFailed: r.tenantsFailed, tenants: r.tenants },
      dedupeKey: 'm8-outreach-steps:failed',
    });
  }
  // `errors` stays out of the job log's summary: failure messages can carry row data.
  return {
    success: r.tenantsFailed === 0,
    tenants: r.tenants,
    tenantsSkipped: r.tenantsSkipped,
    tenantsFailed: r.tenantsFailed,
    autoSend: r.autoSend,
    drafted: r.drafted,
    sent: r.sent,
    closed: r.closed,
    cancelled: r.cancelled,
  };
});
