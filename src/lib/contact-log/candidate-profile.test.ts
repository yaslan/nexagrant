import { beforeEach, describe, expect, it, vi } from 'vitest';

import { canSeeCandidateContact, loadCandidateProfile, parseCandidateOrgKey } from './candidate-profile';

type Fn = ReturnType<typeof vi.fn>;
const tx: {
  opportunity: { findFirst: Fn };
  consortiumSeat: { findFirst: Fn; count: Fn };
  seatCandidate: { findMany: Fn };
  cordisOrganization: { findUnique: Fn };
  partnerOrg: { findFirst: Fn };
  leadOrganization: { findMany: Fn };
  leadContact: { findMany: Fn };
  contactLog: { findMany: Fn };
} = {
  opportunity: { findFirst: vi.fn() },
  consortiumSeat: { findFirst: vi.fn(), count: vi.fn() },
  seatCandidate: { findMany: vi.fn() },
  cordisOrganization: { findUnique: vi.fn() },
  partnerOrg: { findFirst: vi.fn() },
  leadOrganization: { findMany: vi.fn() },
  leadContact: { findMany: vi.fn() },
  contactLog: { findMany: vi.fn() },
};

vi.mock('@/lib/db', () => ({
  withTenant: async (_tenantId: string, cb: (t: unknown) => Promise<unknown>) => cb(tx),
}));

const OWNER = 'user-owner';
const coordinator = { tenantId: 'tenant-a', userId: OWNER, role: 'PIPELINE_MANAGER' };
const member = { tenantId: 'tenant-a', userId: 'user-member', role: 'MEMBER' };
const params = { opportunityId: 'opp-1', seatId: 'seat-1', orgKey: 'PIC-1' };
const PERSON = { id: 'lc-1', fullName: 'Ad Soyad', title: null, email: 'kisi@example.invalid', phone: '+90 000', doNotContact: false };

function seatWith(status: string) {
  tx.consortiumSeat.findFirst.mockResolvedValue({ id: 'seat-1', roleKey: 'research', status, organizationId: 'PIC-1', partnerOrgId: null });
}

beforeEach(() => {
  vi.clearAllMocks();
  tx.opportunity.findFirst.mockResolvedValue({ id: 'opp-1', title: 'Fırsat', ownerId: OWNER });
  seatWith('INVITED');
  tx.seatCandidate.findMany.mockResolvedValue([]);
  tx.cordisOrganization.findUnique.mockResolvedValue({ name: 'Org', shortName: 'O', country: 'ES' });
  tx.leadOrganization.findMany.mockResolvedValue([{ id: 'lo-1' }]);
  // Answers with what was selected, like Prisma would.
  tx.leadContact.findMany.mockImplementation(async ({ select }: { select: Record<string, boolean> }) => [
    Object.fromEntries(Object.keys(select).map((k) => [k, (PERSON as Record<string, unknown>)[k]])),
  ]);
  tx.contactLog.findMany.mockResolvedValue([
    { id: 'cl-1', channel: 'MEETING', summary: 'Toplantı', contactedAt: new Date('2026-12-01T10:00:00Z'), leadContactId: 'lc-1' },
  ]);
  tx.consortiumSeat.count.mockResolvedValue(0);
});

describe('canSeeCandidateContact (NG-18 kural 1)', () => {
  it('before acceptance: only the owner holding the invite permission', () => {
    const base = { accepted: false, opportunityOwnerId: OWNER };
    expect(canSeeCandidateContact({ ...base, viewerRole: 'PIPELINE_MANAGER', viewerUserId: OWNER })).toBe(true);
    expect(canSeeCandidateContact({ ...base, viewerRole: 'PIPELINE_MANAGER', viewerUserId: 'someone-else' })).toBe(false);
    expect(canSeeCandidateContact({ ...base, viewerRole: 'MEMBER', viewerUserId: OWNER })).toBe(false);
  });

  it('before acceptance: nobody when the opportunity has no owner', () => {
    expect(canSeeCandidateContact({ accepted: false, opportunityOwnerId: null, viewerRole: 'OWNER', viewerUserId: 'u' })).toBe(false);
    expect(canSeeCandidateContact({ accepted: false, opportunityOwnerId: '', viewerRole: 'OWNER', viewerUserId: '' })).toBe(false);
  });

  it('after acceptance: any viewer of the consortium', () => {
    expect(canSeeCandidateContact({ accepted: true, opportunityOwnerId: OWNER, viewerRole: 'MEMBER', viewerUserId: 'u' })).toBe(true);
  });
});

describe('parseCandidateOrgKey', () => {
  it('reads a CORDIS PIC and a partner key', () => {
    expect(parseCandidateOrgKey('PIC-1')).toEqual({ kind: 'cordis', pic: 'PIC-1' });
    expect(parseCandidateOrgKey('partner:po-1')).toEqual({ kind: 'partner', partnerOrgId: 'po-1' });
  });

  it('refuses empty keys', () => {
    for (const k of ['', '  ', 'partner:', null, undefined]) expect(parseCandidateOrgKey(k)).toBeNull();
  });
});

describe('loadCandidateProfile', () => {
  it('gives the inviting coordinator the people and the named history', async () => {
    const p = await loadCandidateProfile(coordinator, params);
    expect(p?.standing).toBe('invited');
    expect(p?.contacts).toEqual([PERSON]);
    expect(p?.history[0]?.personName).toBe('Ad Soyad');
  });

  it('selects only ids for a member before acceptance, and returns no details', async () => {
    const p = await loadCandidateProfile(member, params);
    const select = tx.leadContact.findMany.mock.calls[0]?.[0]?.select;
    expect(select).toEqual({ id: true });
    expect(p?.contacts).toBeNull();
    expect(p?.history).toHaveLength(1);
    expect(p?.history[0]?.personName).toBeNull();
    expect(JSON.stringify(p)).not.toContain('kisi@example.invalid');
  });

  it('does not read the note of a history row before acceptance (K-590908 = A)', async () => {
    const p = await loadCandidateProfile(member, params);
    const select = tx.contactLog.findMany.mock.calls[0]?.[0]?.select;
    expect(select).not.toHaveProperty('summary');
    // The date and the channel stay; the note is null, never the text.
    expect(p?.history[0]?.summary).toBeNull();
    expect(p?.history[0]?.channel).toBe('MEETING');
    expect(p?.history[0]?.contactedAt).toBe('2026-12-01T10:00:00.000Z');
    expect(JSON.stringify(p)).not.toContain('Toplantı');
  });

  it('gives the coordinator the note text of each history row', async () => {
    const p = await loadCandidateProfile(coordinator, params);
    const select = tx.contactLog.findMany.mock.calls[0]?.[0]?.select;
    expect(select).toHaveProperty('summary', true);
    expect(p?.history[0]?.summary).toBe('Toplantı');
  });

  it('shows the note to a member once the seat is CONFIRMED', async () => {
    seatWith('CONFIRMED');
    const p = await loadCandidateProfile(member, params);
    expect(p?.history[0]?.summary).toBe('Toplantı');
  });

  it('shows the details to a member once the seat is CONFIRMED', async () => {
    seatWith('CONFIRMED');
    const p = await loadCandidateProfile(member, params);
    expect(p?.standing).toBe('accepted');
    expect(p?.contacts).toEqual([PERSON]);
  });

  it('turns the duplicate count into a boolean and counts only other live opportunities', async () => {
    tx.consortiumSeat.count.mockResolvedValue(2);
    const p = await loadCandidateProfile(member, params);
    expect(p?.duplicate).toBe(true);
    const where = tx.consortiumSeat.count.mock.calls[0]?.[0]?.where;
    expect(where).toMatchObject({
      tenantId: 'tenant-a',
      opportunityId: { not: 'opp-1' },
      status: { in: ['INVITED', 'CONFIRMED'] },
      opportunity: { deletedAt: null },
      organizationId: 'PIC-1',
    });
  });

  it('answers null for a missing opportunity, seat, or an organisation not on the seat', async () => {
    tx.opportunity.findFirst.mockResolvedValueOnce(null);
    expect(await loadCandidateProfile(coordinator, params)).toBeNull();

    tx.consortiumSeat.findFirst.mockResolvedValueOnce(null);
    expect(await loadCandidateProfile(coordinator, params)).toBeNull();

    expect(await loadCandidateProfile(coordinator, { ...params, orgKey: 'PIC-OTHER' })).toBeNull();
    expect(await loadCandidateProfile(coordinator, { ...params, orgKey: '' })).toBeNull();
  });

  it('refuses a blank tenant', async () => {
    await expect(loadCandidateProfile({ ...coordinator, tenantId: ' ' }, params)).rejects.toThrow(/tenantId/);
  });
});
