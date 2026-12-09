import { beforeEach, describe, expect, it, vi } from 'vitest';

import tr from '../../../messages/tr.json';
import en from '../../../messages/en.json';

import {
  recordContactLog,
  canProcessPersonData,
  ContactLogInputSchema,
  CONTACT_LOG_RULE_KEY,
  contactLogRefusalKey,
  type ContactLogRefusal,
} from './records';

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

/** Resolves a dotted i18n key ("ContactLog.refusal.notFound") in a parsed messages file. */
function lookup(messages: unknown, key: string): string | undefined {
  let node: unknown = messages;
  for (const part of key.split('.')) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' ? node : undefined;
}

describe('ContactLog i18n: no-name rule and refusal messages (NG-56 Q1, TR + EN)', () => {
  const refusals: ContactLogRefusal[] = [
    'NOT_FOUND',
    'NOT_APPLIED',
    'PERSON_NOT_FOUND',
    'CONTACT_DETAILS_IN_SUMMARY',
    'INVALID_INPUT',
  ];

  it('the rule key resolves in TR and EN and tells the writer to leave names out', () => {
    const trRule = lookup(tr, CONTACT_LOG_RULE_KEY);
    const enRule = lookup(en, CONTACT_LOG_RULE_KEY);
    expect(trRule).toMatch(/adını yazmayın/);
    expect(trRule).toMatch(/kurum ve rol/);
    expect(enRule).toMatch(/Do not write a person's name/);
    expect(enRule).toMatch(/organisation and role/);
  });

  it.each(refusals)('%s maps to a non-empty message in both TR and EN', (refusal) => {
    const key = contactLogRefusalKey(refusal);
    expect(lookup(tr, key)?.length ?? 0).toBeGreaterThan(0);
    expect(lookup(en, key)?.length ?? 0).toBeGreaterThan(0);
  });

  it('a refused e-mail in the summary maps to the contact-details message, not a generic one', async () => {
    const result = await recordContactLog(scope, { ...base, summary: 'Yanıt: ali@example.com' });
    expect(result).toEqual({ refused: 'CONTACT_DETAILS_IN_SUMMARY' });
    const key = contactLogRefusalKey('CONTACT_DETAILS_IN_SUMMARY');
    expect(key).toBe('ContactLog.refusal.contactDetailsInSummary');
    expect(lookup(tr, key)).toMatch(/e-posta adresi veya telefon numarası/);
    expect(lookup(en, key)).toMatch(/e-mail address or phone number/);
  });
});

describe('ContactLogInputSchema', () => {
  it('rejects an unknown channel and an empty summary', () => {
    expect(ContactLogInputSchema.safeParse({ ...base, channel: 'FAX' }).success).toBe(false);
    expect(ContactLogInputSchema.safeParse({ ...base, summary: '   ' }).success).toBe(false);
  });
});
