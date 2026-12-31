import { describe, expect, it } from 'vitest';
import { type CallFitCall, scoreOpenCallsQueued } from '@/modules/m0/server/call-fit';
import {
  enqueue,
  hasRoom,
  MAX_PENDING,
  MAX_PENDING_PER_TENANT,
  pendingCount,
  takePlace,
  tenantPendingCount,
  trackedTenantCount,
  yieldTurn,
} from '@/modules/m0/server/scoring-queue';

const NOW = '2026-12-27T17:56:00.000Z';

const call = (identifier: string): CallFitCall => ({
  identifier,
  title: `Turizm agenda ${identifier}`,
  keywords: ['turizm'],
  description: 'kırsal turizm ve kültür',
  callTitle: null,
  eligibleCountries: ['TR'],
  eligibleApplicantTypes: [],
  trl: 5,
  deadlineAts: ['2027-09-01T17:00:00.000Z'],
});

const profile = { country: 'TR', orgType: 'SME', trlRange: [4, 7] as const, keywords: ['turizm'] };

describe('scoring queue early check (NG-695)', () => {
  it('hasRoom answers exactly what takePlace would admit, and reserves nothing', () => {
    // Whole queue full: both refuse.
    const full: Array<() => void> = [];
    for (let i = 0; i < MAX_PENDING; i += 1) {
      const leave = takePlace(`q-${Math.floor(i / MAX_PENDING_PER_TENANT)}`);
      if (leave === null) throw new Error(`place ${i} refused`);
      full.push(leave);
    }
    try {
      const before = pendingCount();
      expect(hasRoom('fresh')).toBe(false);
      expect(takePlace('fresh')).toBeNull();
      expect(pendingCount()).toBe(before);
    } finally {
      full.forEach((leave) => leave());
    }

    // Tenant at its share, queue not full: both refuse that tenant, admit another.
    const share: Array<() => void> = [];
    for (let i = 0; i < MAX_PENDING_PER_TENANT; i += 1) {
      const leave = takePlace('share');
      if (leave === null) throw new Error(`share place ${i} refused`);
      share.push(leave);
    }
    try {
      const before = pendingCount();
      expect(hasRoom('share')).toBe(false);
      expect(takePlace('share')).toBeNull();
      expect(hasRoom('other')).toBe(true);
      expect(pendingCount()).toBe(before);
      expect(tenantPendingCount('share')).toBe(MAX_PENDING_PER_TENANT);
    } finally {
      share.forEach((leave) => leave());
    }
    expect(tenantPendingCount('share')).toBe(0);
    expect(hasRoom('share')).toBe(true);
    const again = takePlace('share');
    expect(again).not.toBeNull();
    again?.();
    expect(tenantPendingCount('share')).toBe(0);
  });
});

describe('scoring queue bound (NG-667)', () => {
  it('admits exactly `limit` places, refuses the next one, and admits again after a release', () => {
    const held: Array<() => void> = [];
    for (let i = 0; i < 3; i += 1) {
      const leave = takePlace('t', { total: 3 });
      expect(leave).not.toBeNull();
      held.push(leave!);
    }
    expect(takePlace('t', { total: 3 })).toBeNull();

    held.pop()!();
    const again = takePlace('t', { total: 3 });
    expect(again).not.toBeNull();
    again!();
    held.forEach((leave) => leave());
  });

  it('a place is given back once: calling its release twice gives back one place, not two', () => {
    const before = pendingCount();
    const leave = takePlace('t');
    expect(pendingCount()).toBe(before + 1);
    leave!();
    leave!();
    expect(pendingCount()).toBe(before);
  });

  it('the default bound admits 300 requests at once (the measured load), and refuses above MAX_PENDING', () => {
    const before = pendingCount();
    const held: Array<() => void> = [];
    // Spread over tenants, each at its own cap, so the total bound (not the tenant cap) is what refuses.
    for (let i = 0; i < MAX_PENDING; i += 1) {
      const leave = takePlace(`t-${Math.floor(i / MAX_PENDING_PER_TENANT)}`);
      expect(leave).not.toBeNull();
      held.push(leave!);
    }
    expect(MAX_PENDING).toBeGreaterThan(300);
    expect(takePlace('t-new')).toBeNull();
    expect(pendingCount()).toBe(before + MAX_PENDING);
    held.forEach((leave) => leave());
    expect(pendingCount()).toBe(before);
  });

  it('NG-680: one tenant holds at most MAX_PENDING_PER_TENANT; another tenant still gets a place', () => {
    const held: Array<() => void> = [];
    for (let i = 0; i < MAX_PENDING_PER_TENANT; i += 1) held.push(takePlace('big')!);
    expect(takePlace('big')).toBeNull();
    expect(tenantPendingCount('big')).toBe(MAX_PENDING_PER_TENANT);
    const other = takePlace('small');
    expect(other).not.toBeNull();
    other!();
    held.forEach((leave) => leave());
  });

  it('NG-680: a tenant whose places are all given back leaves no entry behind', () => {
    const before = trackedTenantCount();
    const a = takePlace('gone-1')!;
    const b = takePlace('gone-1')!;
    expect(tenantPendingCount('gone-1')).toBe(2);
    a();
    b();
    expect(tenantPendingCount('gone-1')).toBe(0);
    expect(trackedTenantCount()).toBe(before);
    a();
    expect(trackedTenantCount()).toBe(before);
  });

  it('a place taken by a request that then fails is given back in finally (no leak on the error path)', async () => {
    const before = pendingCount();
    const handle = async (): Promise<void> => {
      const leave = takePlace('t');
      try {
        await Promise.reject(new Error('db down'));
      } finally {
        leave!();
      }
    };
    await expect(handle()).rejects.toThrow('db down');
    expect(pendingCount()).toBe(before);
  });

  it('a queued job whose client has gone is skipped; the job behind it still runs and gets its result', async () => {
    const controller = new AbortController();
    let ranGone = false;
    const slow = enqueue(async () => {
      await yieldTurn();
      await yieldTurn();
      return 'first';
    });
    const gone = enqueue(() => {
      ranGone = true;
      return 'never';
    }, controller.signal);
    const next = enqueue(async () => 'second');
    controller.abort();

    await expect(slow).resolves.toBe('first');
    await expect(gone).rejects.toBeDefined();
    await expect(next).resolves.toBe('second');
    expect(ranGone).toBe(false);
  });

  it('scoring stops between calls when its client goes away, and the next caller still gets its full result', async () => {
    const calls = Array.from({ length: 60 }, (_, i) => call(`C-${i}`));
    const controller = new AbortController();
    const gone = scoreOpenCallsQueued(profile, calls, NOW, controller.signal);
    setImmediate(() => controller.abort());

    await expect(gone).rejects.toBeDefined();

    const fresh = await scoreOpenCallsQueued(profile, calls, NOW);
    expect(fresh.items).toHaveLength(60);
  });
});
