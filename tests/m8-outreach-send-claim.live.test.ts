import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { backendPid, waitForLockWaitOrSettle } from './helpers/lock-wait';
import { ageClaim, gate, openOutreachSendWorld, type OutreachSendWorld } from './helpers/outreach-send-world';
import { requireId } from './helpers/teardown-guard';
import { withTenantOn, type TenantTx } from '@/lib/db';
import { MailSendError } from '@/lib/email/mailer';
import { runOutreachSteps } from '@/lib/jobs/tasks/m8-outreach-steps';
import { runTenantOutreachSteps } from '@/modules/m8/server/outreach-schedule';
import {
  claimOutreachStep,
  sendOutreachSteps,
  settleOutreachSend,
  sweepAbandonedSends,
  type OutreachSender,
} from '@/modules/m8/server/outreach-send';
import { markOutreachStepSent, returnOutreachStepToDraft } from '@/modules/m8/server/outreach-sent';

/**
 * NG-577: the parts of one send (claim, result, sweep) and what a user may do with a send nobody could
 * confirm, on the real database as `fabrika_app`. The whole run is in
 * tests/m8-outreach-send-outbox.live.test.ts. No mail leaves: every sender here is a fake.
 */

const SUITE = 'm8-outreach-send-claim.live';
const RUN = `ng577c-${Date.now().toString(36)}`;

let w: OutreachSendWorld;
let skipReason = 'world not opened';

beforeAll(async () => {
  const opened = await openOutreachSendWorld(SUITE, RUN);
  if ('skipReason' in opened) skipReason = opened.skipReason;
  else {
    w = opened.world;
    skipReason = '';
  }
});
beforeEach((ctx) => {
  if (skipReason) ctx.skip(skipReason);
});
afterAll(async () => {
  if (!skipReason) await w.close();
});

const rowOf = (id: string) => w.admin.outreachStep.findUniqueOrThrow({ where: { id } });
const audits = (tenantId: string, target: string) =>
  w.admin.auditEvent.findMany({ where: { tenantId, target }, select: { type: true, actorId: true, data: true }, orderBy: { createdAt: 'asc' } });
const claim = (tenantId: string, stepId: string) => w.runTenant(tenantId, (tx) => claimOutreachStep(tx, { tenantId, stepId, now: new Date() }));
const deliver = (tenantId: string, stepIds: string[], send: OutreachSender, over: Partial<Parameters<typeof sendOutreachSteps>[0]> = {}) =>
  sendOutreachSteps({ tenantId, stepIds, send, runTenant: w.runTenant, mayContinue: async () => true, ...over });
const run = (tenantId: string, send: OutreachSender) =>
  runOutreachSteps({ autoSend: true, send, tenantIds: [tenantId], runTenant: w.runTenant, moduleAccess: async () => ({ allowed: true }) });

/** A step claimed and left, as after a crash; returns its token. */
async function claimed(tenantId: string, stepId: string): Promise<string> {
  const c = await claim(tenantId, stepId);
  if (c.outcome !== 'claimed') throw new Error(`expected a claim, got ${c.outcome}`);
  return c.token;
}

describe('claim', () => {
  test('the plan leaves the step PENDING; a sent step carries the acceptance time and one audit row', async () => {
    const { tenantId } = await w.tenant('ok');
    const s = await w.series(tenantId, 'ok', { due: 5 });
    const queue: string[] = [];
    await w.runTenant(tenantId, (tx) => runTenantOutreachSteps(tx, { tenantId, now: new Date(), autoSend: true, sendQueue: queue }));
    expect(queue).toEqual([s.step[5]]);
    expect((await rowOf(s.step[5])).status).toBe('PENDING');

    const seen: unknown[] = [];
    const counts = await deliver(tenantId, queue, async (step) => {
      seen.push({ ...step, status: (await rowOf(step.id)).status });
    });
    expect(counts).toEqual({ sent: 1, drafted: 0, cancelled: 0, unconfirmed: 0, resultsLost: 0, errors: [] });
    // The claim is committed (another connection reads it) before the mail leaves.
    expect(seen).toEqual([{ id: s.step[5], seatId: s.seatId, organizationId: s.organizationId, day: 5, status: 'SENDING' }]);
    const row = await rowOf(s.step[5]);
    expect(row.status).toBe('SENT');
    expect(row.sendAcceptedAt).toBeInstanceOf(Date);
    expect(await audits(tenantId, s.step[5])).toEqual([
      { type: 'outreach.step.auto_sent', actorId: null, data: { from: 'SENDING', to: 'SENT', seatId: s.seatId, day: 5 } },
    ]);
    // A step that is not PENDING any more cannot be claimed again.
    expect(await claim(tenantId, s.step[5])).toEqual({ outcome: 'skipped' });
    expect((await rowOf(s.step[5])).status).toBe('SENT');
  });

  test('the seat was declined between the plan and the claim: 0 mails, the series is cancelled', async () => {
    const { tenantId } = await w.tenant('late');
    const s = await w.series(tenantId, 'late', { due: 5 });
    // Only the seat, so the claim itself has to notice it.
    await w.admin.consortiumSeat.update({ where: { id: s.seatId }, data: { status: 'DECLINED' } });
    let sends = 0;
    const counts = await deliver(tenantId, [s.step[5]], async () => void sends++);
    expect(sends).toBe(0);
    expect(counts).toMatchObject({ sent: 0, cancelled: 3 });
    for (const day of [5, 10, 14] as const) {
      expect(await rowOf(s.step[day])).toMatchObject({ status: 'CANCELLED', outcome: 'DECLINED' });
    }
  });

  test('a decline that is still open makes the claim wait for the seat, and then nothing is sent', async () => {
    const { tenantId } = await w.tenant('seatlock');
    const s = await w.series(tenantId, 'seatlock');
    const written = gate();
    const commit = gate();
    const declining = withTenantOn(w.other, tenantId, async (tx) => {
      await tx.consortiumSeat.updateMany({ where: { id: requireId(s.seatId, 'seat'), tenantId }, data: { status: 'DECLINED' } });
      written.open();
      await commit.opened;
    });
    await written.opened;
    let pid: number | undefined;
    const claiming = w.runTenant(tenantId, async (tx) => {
      pid = await backendPid(tx);
      return claimOutreachStep(tx, { tenantId, stepId: s.step[1], now: new Date() });
    });
    claiming.catch(() => {});
    const seen = await waitForLockWaitOrSettle(w.admin, () => pid, claiming);
    commit.open();
    await declining;
    expect((await claiming).outcome).toBe('cancelled');
    expect(seen).toBe('lock_wait');
    expect((await rowOf(s.step[1])).status).toBe('CANCELLED');
  });

  test('a closed series is not mailed', async () => {
    const { tenantId } = await w.tenant('closed');
    const s = await w.series(tenantId, 'closed', { due: 10 });
    await w.admin.outreachStep.update({ where: { id: s.step[14] }, data: { status: 'DONE', outcome: 'NO_RESPONSE' } });
    expect(await claim(tenantId, s.step[10])).toEqual({ outcome: 'skipped' });
    expect((await rowOf(s.step[10])).status).toBe('PENDING');
  });
});

describe('result', () => {
  test('a refusal gives the draft back and the next run does not mail it', async () => {
    const { tenantId } = await w.tenant('refused');
    const s = await w.series(tenantId, 'refused');
    let sends = 0;
    const send: OutreachSender = async () => {
      sends++;
      throw new MailSendError('EENVELOPE', 550);
    };
    expect(await run(tenantId, send)).toMatchObject({ sent: 0, drafted: 1, unconfirmed: 0, tenantsFailed: 0 });
    expect((await rowOf(s.step[1])).status).toBe('DRAFTED');
    await run(tenantId, send);
    expect(sends).toBe(1);
    expect(await audits(tenantId, s.step[1])).toEqual([]);
  });

  test('only the holder of the claim writes the result', async () => {
    const { tenantId } = await w.tenant('token');
    const s = await w.series(tenantId, 'token');
    const token = await claimed(tenantId, s.step[1]);
    const settle = (t: string) =>
      w.runTenant(tenantId, (tx) => settleOutreachSend(tx, { tenantId, stepId: s.step[1], token: t, result: 'sent', now: new Date() }));
    expect(await settle('another-token')).toBe(false);
    expect((await rowOf(s.step[1])).status).toBe('SENDING');
    expect(await audits(tenantId, s.step[1])).toEqual([]);
    expect(await settle(token)).toBe(true);
    // Told twice, recorded once.
    expect(await settle(token)).toBe(false);
    expect(await audits(tenantId, s.step[1])).toHaveLength(1);
  });

  test('a send that outlives the wait is unconfirmed; when it ends well later, the row says SENT', async () => {
    const { tenantId } = await w.tenant('slow');
    const s = await w.series(tenantId, 'slow');
    const release = gate();
    const counts = await deliver(tenantId, [s.step[1]], () => release.opened, { timeoutMs: 30 });
    expect(counts).toMatchObject({ sent: 0, unconfirmed: 1 });
    expect((await rowOf(s.step[1])).status).toBe('SEND_UNCONFIRMED');
    release.open();
    await expect.poll(async () => (await rowOf(s.step[1])).status, { timeout: 10_000 }).toBe('SENT');
    expect((await rowOf(s.step[1])).sendAcceptedAt).toBeInstanceOf(Date);
    expect(await audits(tenantId, s.step[1])).toEqual([
      { type: 'outreach.step.auto_sent', actorId: null, data: { from: 'SEND_UNCONFIRMED', to: 'SENT', seatId: s.seatId, day: 1 } },
    ]);
  });

  test('the run stops at the cap and when M8 is switched off; what is left stays PENDING', async () => {
    const { tenantId } = await w.tenant('cap');
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await w.series(tenantId, `cap-${i}`, { order: i })).step[1]);
    const sent: string[] = [];
    const send: OutreachSender = async (step) => void sent.push(step.id);
    await deliver(tenantId, ids, send, { maxSends: 2 });
    expect(sent).toEqual(ids.slice(0, 2));
    let asked = 0;
    await deliver(tenantId, ids.slice(2), send, { mayContinue: async () => ++asked === 1 });
    expect(sent).toEqual(ids.slice(0, 3));
    expect((await rowOf(ids[3]!)).status).toBe('PENDING');
  });
});

describe('abandoned sends', () => {
  test('the sweep takes a claim older than 15 minutes, not a younger one', async () => {
    const { tenantId } = await w.tenant('sweep');
    const old = await w.series(tenantId, 'sweep-old');
    const young = await w.series(tenantId, 'sweep-young');
    for (const s of [old, young]) await claimed(tenantId, s.step[1]);
    await ageClaim(w.admin, old.step[1], 16);
    await ageClaim(w.admin, young.step[1], 14);
    const sweep = () => w.runTenant(tenantId, (tx) => sweepAbandonedSends(tx, { tenantId, now: new Date() }));
    expect(await sweep()).toBe(1);
    expect((await rowOf(old.step[1])).status).toBe('SEND_UNCONFIRMED');
    expect((await rowOf(young.step[1])).status).toBe('SENDING');
    expect(await sweep()).toBe(0);
  });

  test('"Gönderdim" is refused on a live send and taken on an abandoned one; a late result changes nothing', async () => {
    const { tenantId, userId } = await w.tenant('mark');
    const s = await w.series(tenantId, 'mark');
    const token = await claimed(tenantId, s.step[1]);
    const mark = () =>
      w.runTenant(tenantId, (tx) => markOutreachStepSent(tx, { tenantId, stepId: s.step[1], actorId: userId, now: new Date() }));
    expect(await mark()).toBe('not_markable');
    await ageClaim(w.admin, s.step[1], 16);
    expect(await mark()).toBe('marked');
    const late = await w.runTenant(tenantId, (tx) =>
      settleOutreachSend(tx, { tenantId, stepId: s.step[1], token, result: 'sent', now: new Date() }),
    );
    expect(late).toBe(false);
    expect(await rowOf(s.step[1])).toMatchObject({ status: 'SENT', sendAcceptedAt: null });
    expect(await audits(tenantId, s.step[1])).toEqual([
      { type: 'outreach.step.marked_sent', actorId: userId, data: { from: 'SENDING', to: 'SENT', seatId: s.seatId, day: 1 } },
    ]);
  });

  test('"Taslağa al": only an unconfirmed step of a standing seat; the job does not mail it again', async () => {
    const { tenantId, userId } = await w.tenant('back');
    const s = await w.series(tenantId, 'back');
    await claimed(tenantId, s.step[1]);
    const back = () =>
      w.runTenant(tenantId, (tx) => returnOutreachStepToDraft(tx, { tenantId, stepId: s.step[1], actorId: userId, now: new Date() }));
    expect(await back()).toBe('not_returnable');
    await w.admin.outreachStep.update({ where: { id: s.step[1] }, data: { status: 'SEND_UNCONFIRMED' } });
    await w.admin.consortiumSeat.update({ where: { id: s.seatId }, data: { status: 'DECLINED' } });
    expect(await back()).toBe('not_returnable');
    await w.admin.consortiumSeat.update({ where: { id: s.seatId }, data: { status: 'INVITED' } });
    expect(await back()).toBe('returned');
    expect(await back()).toBe('not_returnable');
    expect((await rowOf(s.step[1])).status).toBe('DRAFTED');
    expect(await audits(tenantId, s.step[1])).toEqual([
      { type: 'outreach.step.returned_to_draft', actorId: userId, data: { from: 'SEND_UNCONFIRMED', to: 'DRAFTED', seatId: s.seatId, day: 1 } },
    ]);
    let sends = 0;
    await run(tenantId, async () => void sends++);
    expect(sends).toBe(0);
  });
});

test('RLS: another tenant can neither claim, settle, sweep, mark nor take back the step', async () => {
  const a = await w.tenant('rls-a');
  const b = await w.tenant('rls-b');
  const s = await w.series(a.tenantId, 'rls');
  const stepId = s.step[1];
  // Tenant B's scope; naming tenant A in the arguments leaves only the policy in the way.
  const asB = <T>(cb: (tx: TenantTx) => Promise<T>) => withTenantOn(w.rls, b.tenantId, cb);
  const now = new Date();
  expect(await asB((tx) => claimOutreachStep(tx, { tenantId: a.tenantId, stepId, now }))).toEqual({ outcome: 'skipped' });
  expect((await rowOf(stepId)).status).toBe('PENDING');
  const token = await claimed(a.tenantId, stepId);
  await ageClaim(w.admin, stepId, 16);
  for (const tenantId of [a.tenantId, b.tenantId]) {
    expect(await asB((tx) => settleOutreachSend(tx, { tenantId, stepId, token, result: 'sent', now }))).toBe(false);
    expect(await asB((tx) => sweepAbandonedSends(tx, { tenantId, now }))).toBe(0);
    expect(await asB((tx) => markOutreachStepSent(tx, { tenantId, stepId, actorId: b.userId, now }))).toBe('not_found');
    expect(await asB((tx) => returnOutreachStepToDraft(tx, { tenantId, stepId, actorId: b.userId, now }))).toBe('not_found');
  }
  expect(await rowOf(stepId)).toMatchObject({ status: 'SENDING', sendClaimToken: token });
});
