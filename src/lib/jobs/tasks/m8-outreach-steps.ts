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

type TenantRunner = <T>(tenantId: string, callback: (tx: TenantTx) => Promise<T>) => Promise<T>;

const TENANT_PAGE = 500;

export interface OutreachStepsResult extends OutreachRunCounts {
  tenants: number;
  tenantsFailed: number;
  autoSend: boolean;
  errors: string[];
}

/**
 * One run over every live tenant (or `tenantIds`): each tenant's due follow-up steps in one
 * transaction under its own scope. A tenant that fails is counted; it does not stop the others.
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
} = {}): Promise<OutreachStepsResult> {
  const now = options.now ?? new Date();
  const autoSend = options.autoSend ?? outreachAutoSendEnabled();
  const runTenant: TenantRunner = options.runTenant ?? ((id, cb) => withTenant(id, cb));
  const out: OutreachStepsResult = {
    tenants: 0, tenantsFailed: 0, drafted: 0, sent: 0, closed: 0, cancelled: 0, autoSend, errors: [],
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
    tenantsFailed: r.tenantsFailed,
    autoSend: r.autoSend,
    drafted: r.drafted,
    sent: r.sent,
    closed: r.closed,
    cancelled: r.cancelled,
  };
});
