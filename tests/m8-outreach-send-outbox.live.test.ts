import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { backendPid, waitForLockWaitOrSettle } from './helpers/lock-wait';
import { ageClaim, gate, openOutreachSendWorld, type OutreachSendWorld, type SeededSeries } from './helpers/outreach-send-world';
import { withTenantOn, type TenantTx } from '@/lib/db';
import { runOutreachSteps } from '@/lib/jobs/tasks/m8-outreach-steps';
import { markOutreachStepSent } from '@/modules/m8/server/outreach-sent';
import { declineInvitedSeat } from '@/modules/m8/server/seat-transitions';

/**
 * NG-577: no outreach mail is sent inside a database transaction. The run commits a claim (SENDING),
 * sends with no transaction and no lock, then writes the result. Everything here goes through
 * `runOutreachSteps({ send })` with a fake sender; the app wires no sender (see
 * tests/m8-outreach-job-sends-nothing.live.test.ts).
 *
 * Fail → pass: on the code before NG-577 (`send` awaited inside the tenant transaction) the lock
 * tests see `lock_wait`, and every duplicate/crash test sees the same step sent twice.
 *
 * `.live`: needs Postgres and `pnpm db:rls-role`. Skips locally without a database, fails in CI.
 */

const SUITE = 'm8-outreach-send-outbox.live';
const RUN = `ng577o-${Date.now().toString(36)}`;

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

type Send = NonNullable<NonNullable<Parameters<typeof runOutreachSteps>[0]>['send']>;

const run = (tenantId: string, send: Send, over: Parameters<typeof runOutreachSteps>[0] = {}) =>
  runOutreachSteps({ autoSend: true, send, tenantIds: [tenantId], runTenant: w.runTenant, moduleAccess: async () => ({ allowed: true }), ...over });

const statusOf = async (stepId: string) =>
  (await w.admin.outreachStep.findUniqueOrThrow({ where: { id: stepId }, select: { status: true } })).status as string;

/** Runs `work` in its own transaction while a send is open; says whether it had to wait for a lock. */
async function whileSending<T>(tenantId: string, work: (tx: TenantTx) => Promise<T>) {
  const inSend = gate();
  const release = gate();
  const running = run(tenantId, async () => {
    inSend.open();
    await release.opened;
  });
  await Promise.race([inSend.opened, running.then((r) => Promise.reject(new Error(`run ended before send: ${JSON.stringify(r)}`)))]);
  let pid: number | undefined;
  const user = withTenantOn(w.other, tenantId, async (tx) => {
    pid = await backendPid(tx);
    return work(tx);
  });
  user.catch(() => {});
  const seen = await waitForLockWaitOrSettle(w.admin, () => pid, user);
  release.open();
  const [answer, result] = await Promise.all([user, running]);
  return { seen, answer, result };
}

describe('NG-577: a send in flight holds no lock', () => {
  test('"Gönderdim" on another draft of the same series finishes while the mail is being sent', async () => {
    const { tenantId, userId } = await w.tenant('mark');
    const s = await w.series(tenantId, 'mark', { due: 5 });
    const r = await whileSending(tenantId, (tx) =>
      markOutreachStepSent(tx, { tenantId, stepId: s.step[1], actorId: userId, now: new Date() }),
    );
    expect(r.seen).toBe('settled');
    expect(r.answer).toBe('marked');
    expect(await statusOf(s.step[5])).toBe('SENT');
  });

  test('a decline finishes while the mail is being sent; the rest of the series stops', async () => {
    const { tenantId } = await w.tenant('decline');
    const s = await w.series(tenantId, 'decline', { due: 5 });
    const r = await whileSending(tenantId, (tx) =>
      declineInvitedSeat(tx, { tenantId, seatId: s.seatId, opportunityId: s.opportunityId, now: new Date() }),
    );
    expect(r.seen).toBe('settled');
    expect(r.answer).toBe('declined');
    // The mail on its way cannot be called back: the server took it, so the row says SENT.
    expect(await statusOf(s.step[5])).toBe('SENT');
    expect(await statusOf(s.step[10])).toBe('CANCELLED');
    expect(await statusOf(s.step[14])).toBe('CANCELLED');
  });
});

describe('NG-577: no step is mailed twice', () => {
  const counter = () => {
    const sends = new Map<string, number>();
    return { sends, hit: (id: string) => sends.set(id, (sends.get(id) ?? 0) + 1), max: () => Math.max(0, ...sends.values()) };
  };

  test('the 4th of 5 sends fails: the others stay sent, and the next run mails nobody again', async () => {
    const { tenantId } = await w.tenant('fourth');
    const all: SeededSeries[] = [];
    for (let i = 0; i < 5; i++) all.push(await w.series(tenantId, `fourth-${i}`, { order: i }));
    const c = counter();
    const send: Send = async (step) => {
      c.hit(step.id);
      if (step.id === all[3]!.step[1]) throw new Error('socket closed');
    };
    await run(tenantId, send);
    await run(tenantId, send);
    expect([...c.sends.values()]).toEqual([1, 1, 1, 1, 1]);
    expect(await Promise.all(all.map((s) => statusOf(s.step[1])))).toEqual(['SENT', 'SENT', 'SENT', 'SEND_UNCONFIRMED', 'SENT']);
  });

  test('30 sends of 300 ms outlive a transaction budget: each is mailed once over two runs', async () => {
    const { tenantId } = await w.tenant('slow');
    for (let i = 0; i < 30; i++) await w.series(tenantId, `slow-${i}`, { order: i });
    const c = counter();
    const send: Send = async (step) => {
      c.hit(step.id);
      await new Promise((r) => setTimeout(r, 300));
    };
    const first = await run(tenantId, send);
    await run(tenantId, send);
    expect(c.sends.size).toBe(30);
    expect(c.max()).toBe(1);
    expect(first).toMatchObject({ sent: 30, tenantsFailed: 0 });
  }, 60_000);

  test('two runs at the same time share the steps, none is mailed by both', async () => {
    const { tenantId } = await w.tenant('two');
    const all: SeededSeries[] = [];
    for (let i = 0; i < 6; i++) all.push(await w.series(tenantId, `two-${i}`, { order: i }));
    const c = counter();
    const send: Send = async (step) => {
      c.hit(step.id);
      await new Promise((r) => setTimeout(r, 40));
    };
    const [a, b] = await Promise.all([run(tenantId, send), run(tenantId, send)]);
    expect(c.sends.size).toBe(6);
    expect(c.max()).toBe(1);
    expect(a.sent + b.sent).toBe(6);
    expect(await Promise.all(all.map((s) => statusOf(s.step[1])))).toEqual(Array(6).fill('SENT'));
  });

  test('the mail went out but the result could not be written: not mailed again, shown as unconfirmed', async () => {
    const { tenantId } = await w.tenant('settle');
    const s = await w.series(tenantId, 'settle');
    const c = counter();
    const send: Send = async (step) => void c.hit(step.id);
    // Every transaction that commits after the mail left fails at its end.
    const failing = <T>(id: string, cb: (tx: TenantTx) => Promise<T>) =>
      w.runTenant(id, async (tx) => {
        const r = await cb(tx);
        if (c.sends.size > 0) throw new Error('connection lost');
        return r;
      });
    const broken = await run(tenantId, send, { runTenant: failing });
    expect(broken.sent).toBe(0);
    await run(tenantId, send);
    expect(c.sends.get(s.step[1])).toBe(1);
    expect(await statusOf(s.step[1])).toBe('SENDING');
    await ageClaim(w.admin, s.step[1], 16);
    await run(tenantId, send);
    expect(c.sends.get(s.step[1])).toBe(1);
    expect(await statusOf(s.step[1])).toBe('SEND_UNCONFIRMED');
  });
});

const POSIX = process.platform !== 'win32';

describe('NG-577: the worker dies inside a send', () => {
  test.skipIf(!POSIX)('SIGKILL during send: the next runs mail nothing, the step becomes unconfirmed', async () => {
    const { tenantId } = await w.tenant('kill');
    const s = await w.series(tenantId, 'kill');
    const repo = join(import.meta.dirname, '..');
    const child = spawn(process.execPath, ['--import', 'tsx', join(repo, 'tests/helpers/outreach-send-kill-fixture.mts')], {
      cwd: repo,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DATABASE_URL: w.rlsUrl, FIXTURE_TENANT: tenantId },
    });
    const exited = new Promise<NodeJS.Signals | null>((done) => child.once('exit', (_code, signal) => done(signal)));
    let out = '';
    try {
      await new Promise<void>((ok, fail) => {
        const onData = (d: Buffer) => {
          out += d.toString();
          if (out.includes('IN_SEND')) ok();
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        void exited.then(() => fail(new Error(`fixture ended before its send\n${out}`)));
      });
    } finally {
      child.kill('SIGKILL');
    }
    expect(await exited).toBe('SIGKILL');

    const sent: string[] = [];
    const send: Send = async (step) => void sent.push(step.id);
    await run(tenantId, send);
    expect(sent).toEqual([]);
    expect(await statusOf(s.step[1])).toBe('SENDING');
    await ageClaim(w.admin, s.step[1], 16);
    const swept = await run(tenantId, send);
    expect(sent).toEqual([]);
    expect(await statusOf(s.step[1])).toBe('SEND_UNCONFIRMED');
    expect(swept).toMatchObject({ unconfirmed: 1, sent: 0 });
  }, 60_000);
});
