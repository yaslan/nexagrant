import { beforeEach, describe, expect, it, vi } from 'vitest';

import { recordContactLog, canProcessPersonData, ContactLogInputSchema } from './records';

type Tx = {
  opportunity: { findFirst: ReturnType<typeof vi.fn> };
  decisionLog: { count: ReturnType<typeof vi.fn> };
  leadContact: { findFirst: ReturnType<typeof vi.fn> };
  contactLog: { create: ReturnType<typeof vi.fn> };
};

const tx: Tx = {
  opportunity: { findFirst: vi.fn() },
  decisionLog: { count: vi.fn() },
  leadContact: { findFirst: vi.fn() },
  contactLog: { create: vi.fn(async ({ data }: { data: unknown }) => ({ id: 'cl-1', ...(data as object) })) },
};

vi.mock('@/lib/db', () => ({
  withTenant: async (_tenantId: string, cb: (t: unknown) => Promise<unknown>) => cb(tx),
}));

const scope = { tenantId: 'tenant-a', userId: 'user-a', role: 'OWNER' };
const base = { opportunityId: 'opp-1', channel: 'EMAIL' as const, summary: 'İlk görüşme notu' };

beforeEach(() => {
  vi.clearAllMocks();
  tx.opportunity.findFirst.mockResolvedValue({ id: 'opp-1', status: 'ACTIVE' });
  tx.decisionLog.count.mockResolvedValue(0);
  tx.leadContact.findFirst.mockResolvedValue({ id: 'lc-1' });
});

describe('canProcessPersonData (NG-56 §17.3: kişi verisi yalnız başvurudan sonra)', () => {
  it('is false with no APPLY decision', () => {
    expect(canProcessPersonData({ applyCount: 0, status: 'ACTIVE' })).toBe(false);
  });

  it('is true once APPLY exists and the opportunity is not WITHDRAWN', () => {
    expect(canProcessPersonData({ applyCount: 1, status: 'ACTIVE' })).toBe(true);
    expect(canProcessPersonData({ applyCount: 1, status: 'SUBMITTED' })).toBe(true);
  });

  it('is false for a WITHDRAWN opportunity even if it was applied for', () => {
    expect(canProcessPersonData({ applyCount: 1, status: 'WITHDRAWN' })).toBe(false);
  });
});

describe('recordContactLog', () => {
  it('refuses a row that names a person before any APPLY decision, and writes nothing', async () => {
    tx.decisionLog.count.mockResolvedValue(0);
    const result = await recordContactLog(scope, { ...base, leadContactId: 'lc-1' });
    expect(result).toEqual({ refused: 'NOT_APPLIED' });
    expect(tx.leadContact.findFirst).not.toHaveBeenCalled();
    expect(tx.contactLog.create).not.toHaveBeenCalled();
  });

  it('refuses a person row on a WITHDRAWN opportunity', async () => {
    tx.decisionLog.count.mockResolvedValue(1);
    tx.opportunity.findFirst.mockResolvedValue({ id: 'opp-1', status: 'WITHDRAWN' });
    const result = await recordContactLog(scope, { ...base, leadContactId: 'lc-1' });
    expect(result).toEqual({ refused: 'NOT_APPLIED' });
    expect(tx.contactLog.create).not.toHaveBeenCalled();
  });

  it('writes a person row after APPLY, scoped to the tenant', async () => {
    tx.decisionLog.count.mockResolvedValue(1);
    const result = await recordContactLog(scope, { ...base, leadContactId: 'lc-1' });
    expect(result).toMatchObject({ contactLog: { leadContactId: 'lc-1' } });
    expect(tx.contactLog.create).toHaveBeenCalledTimes(1);
    const data = tx.contactLog.create.mock.calls[0]?.[0]?.data;
    expect(data).toMatchObject({ tenantId: 'tenant-a', opportunityId: 'opp-1', createdById: 'user-a' });
    expect(tx.decisionLog.count).toHaveBeenCalledWith({
      where: { tenantId: 'tenant-a', opportunityId: 'opp-1', kind: 'APPLY' },
    });
  });

  it('writes an organisation-level row with no person and no decision needed', async () => {
    tx.decisionLog.count.mockResolvedValue(0);
    const result = await recordContactLog(scope, base);
    expect(result).toMatchObject({ contactLog: { leadContactId: null } });
    expect(tx.decisionLog.count).not.toHaveBeenCalled();
    expect(tx.contactLog.create).toHaveBeenCalledTimes(1);
  });

  it('refuses a summary that carries an e-mail address or phone number', async () => {
    const result = await recordContactLog(scope, { ...base, summary: 'Yanıt: ali@example.com' });
    expect(result).toEqual({ refused: 'CONTACT_DETAILS_IN_SUMMARY' });
    expect(tx.contactLog.create).not.toHaveBeenCalled();
  });

  it('answers NOT_FOUND for another tenant opportunity (no row seen)', async () => {
    tx.opportunity.findFirst.mockResolvedValue(null);
    const result = await recordContactLog(scope, base);
    expect(result).toEqual({ refused: 'NOT_FOUND' });
    expect(tx.contactLog.create).not.toHaveBeenCalled();
  });

  it('throws when the tenant id is missing, so no query runs unscoped', async () => {
    await expect(recordContactLog({ ...scope, tenantId: '' }, base)).rejects.toThrow(/tenantId is required/);
  });
});

describe('ContactLogInputSchema', () => {
  it('rejects an unknown channel and an empty summary', () => {
    expect(ContactLogInputSchema.safeParse({ ...base, channel: 'FAX' }).success).toBe(false);
    expect(ContactLogInputSchema.safeParse({ ...base, summary: '   ' }).success).toBe(false);
  });
});
