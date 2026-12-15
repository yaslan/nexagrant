import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { openOutreachSendWorld, type OutreachSendWorld } from './helpers/outreach-send-world';

/**
 * NG-577: the hourly job wires no sender. With OUTREACH_AUTO_SEND_ENABLED=true it still mails nobody:
 * a due step becomes a draft, as with the switch off. The real task runs over the real database;
 * nodemailer is replaced by a counter and the tenant list is cut to this test's tenant.
 *
 * Any `send` passed in m8OutreachStepsTask turns this red: the step would be claimed, not DRAFTED.
 */

const SUITE = 'm8-outreach-job-sends-nothing.live';
const RUN = `ng577j-${Date.now().toString(36)}`;

const h = vi.hoisted(() => ({
  rls: undefined as import('@prisma/client').PrismaClient | undefined,
  tenantIds: [] as string[],
  mails: vi.fn(async () => ({ accepted: [], rejected: [] })),
  transports: vi.fn(),
}));

vi.mock('nodemailer', () => {
  const createTransport = (...args: unknown[]) => {
    h.transports(...args);
    return { sendMail: h.mails, close: () => {} };
  };
  return { default: { createTransport }, createTransport };
});
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  // The real reader, with the switch on.
  return { ...actual, outreachAutoSendEnabled: () => actual.outreachAutoSendEnabled({ OUTREACH_AUTO_SEND_ENABLED: 'true' }) };
});
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    prisma: { tenant: { findMany: async () => h.tenantIds.map((id) => ({ id })) } },
    withTenant: (id: string, cb: Parameters<typeof actual.withTenant>[1]) => actual.withTenantOn(h.rls!, id, cb),
  };
});

const { m8OutreachStepsTask } = await import('@/lib/jobs/tasks/m8-outreach-steps');

let w: OutreachSendWorld;
let skipReason = 'world not opened';

beforeAll(async () => {
  const opened = await openOutreachSendWorld(SUITE, RUN);
  if ('skipReason' in opened) skipReason = opened.skipReason;
  else {
    w = opened.world;
    h.rls = w.rls;
    skipReason = '';
  }
});
beforeEach((ctx) => {
  if (skipReason) ctx.skip(skipReason);
});
afterAll(async () => {
  if (!skipReason) await w.close();
});

test('the switch is on and a step is due: the job drafts it and sends 0 mails', async () => {
  const { tenantId } = await w.tenant('job');
  h.tenantIds = [tenantId];
  const s = await w.series(tenantId, 'job');
  const lines: string[] = [];
  const log = (m: string) => void lines.push(m);
  const helpers = { job: { id: '1', attempts: 1, max_attempts: 3 }, logger: { info: log, warn: log, error: log, debug: log } };
  await m8OutreachStepsTask({}, helpers as unknown as Parameters<typeof m8OutreachStepsTask>[1]);

  // The run really saw the switch on and really worked this tenant.
  expect(lines.join('\n')).toContain('"autoSend":true');
  expect(lines.join('\n')).toContain('"drafted":1');
  expect(h.transports).not.toHaveBeenCalled();
  expect(h.mails).not.toHaveBeenCalled();
  const row = await w.admin.outreachStep.findUniqueOrThrow({ where: { id: s.step[1] } });
  expect(row).toMatchObject({ status: 'DRAFTED', sendClaimToken: null, sendClaimedAt: null, sendAcceptedAt: null });
  expect(await w.admin.auditEvent.count({ where: { tenantId } })).toBe(0);
});
