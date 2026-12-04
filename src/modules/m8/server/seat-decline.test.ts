import { describe, expect, it, vi } from 'vitest';
import type { TenantTx } from '@/lib/db';
import { canDeclineSeat, declineInvitedSeat } from './seat-transitions';
import { stopOutreachForSeat } from './outreach-schedule';

// NG-420: `declineInvitedSeat` is the rule; the follow-up stop is the sibling module's function, so
// it is replaced here and the test asserts when it is (and is not) called.
vi.mock('./outreach-schedule', () => ({
  startOutreachSeries: vi.fn(async () => 'series'),
  stopOutreachForSeat: vi.fn(async () => 0),
}));

const NOW = new Date('2026-12-02T10:00:00Z');
const ARGS = { tenantId: 'tenant-1', seatId: 'seat-1', opportunityId: 'opp-1', now: NOW };

function fakeTx(seat: { status: string; organizationId: string | null } | null, updated = 1) {
  const findFirst = vi.fn(async () => seat);
  const updateMany = vi.fn(async () => ({ count: updated }));
  return { tx: { consortiumSeat: { findFirst, updateMany } } as unknown as TenantTx, findFirst, updateMany };
}

describe('canDeclineSeat', () => {
  it('follows the confirmation permission: an owner may, a member may not', () => {
    expect(canDeclineSeat('TENANT_OWNER')).toBe(true);
    expect(canDeclineSeat('MEMBER')).toBe(false);
    expect(canDeclineSeat(null)).toBe(false);
  });
});

describe('declineInvitedSeat', () => {
  it('an INVITED seat becomes DECLINED and its pending steps stop with outcome DECLINED', async () => {
    vi.mocked(stopOutreachForSeat).mockClear();
    const { tx, updateMany } = fakeTx({ status: 'INVITED', organizationId: 'org-1' });
    await expect(declineInvitedSeat(tx, ARGS)).resolves.toBe('declined');
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'seat-1', opportunityId: 'opp-1', tenantId: 'tenant-1', status: 'INVITED', organizationId: 'org-1' },
      data: { status: 'DECLINED' },
    });
    expect(stopOutreachForSeat).toHaveBeenCalledTimes(1);
    expect(stopOutreachForSeat).toHaveBeenCalledWith(tx, { tenantId: 'tenant-1', seatId: 'seat-1', outcome: 'DECLINED', now: NOW });
  });

  it('a seat already DECLINED is a no-op: nothing written, no steps touched', async () => {
    vi.mocked(stopOutreachForSeat).mockClear();
    const { tx, updateMany } = fakeTx({ status: 'DECLINED', organizationId: 'org-1' });
    await expect(declineInvitedSeat(tx, ARGS)).resolves.toBe('already');
    expect(updateMany).not.toHaveBeenCalled();
    expect(stopOutreachForSeat).not.toHaveBeenCalled();
  });

  it('a seat that is not INVITED (OPEN, CONFIRMED) is refused and untouched', async () => {
    for (const status of ['OPEN', 'CANDIDATE', 'CONFIRMED']) {
      vi.mocked(stopOutreachForSeat).mockClear();
      const { tx, updateMany } = fakeTx({ status, organizationId: 'org-1' });
      await expect(declineInvitedSeat(tx, ARGS)).resolves.toBe('not_invited');
      expect(updateMany).not.toHaveBeenCalled();
      expect(stopOutreachForSeat).not.toHaveBeenCalled();
    }
  });

  it('a named organisation that is not the invited one changes nothing', async () => {
    vi.mocked(stopOutreachForSeat).mockClear();
    const { tx, updateMany } = fakeTx({ status: 'INVITED', organizationId: 'org-1' });
    await expect(declineInvitedSeat(tx, { ...ARGS, expectedOrganizationId: 'org-2' })).resolves.toBe('changed');
    expect(updateMany).not.toHaveBeenCalled();
    expect(stopOutreachForSeat).not.toHaveBeenCalled();
  });

  it('a seat that moves between the read and the write declines nothing and stops no steps', async () => {
    vi.mocked(stopOutreachForSeat).mockClear();
    const { tx } = fakeTx({ status: 'INVITED', organizationId: 'org-1' }, 0);
    await expect(declineInvitedSeat(tx, ARGS)).resolves.toBe('changed');
    expect(stopOutreachForSeat).not.toHaveBeenCalled();
  });

  it('a seat that is not in this tenant or opportunity is not found', async () => {
    const { tx, updateMany } = fakeTx(null);
    await expect(declineInvitedSeat(tx, ARGS)).resolves.toBe('not_found');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('a missing id is not found, before any read', async () => {
    const { tx, findFirst } = fakeTx({ status: 'INVITED', organizationId: 'org-1' });
    await expect(declineInvitedSeat(tx, { ...ARGS, seatId: '' })).resolves.toBe('not_found');
    expect(findFirst).not.toHaveBeenCalled();
  });
});
