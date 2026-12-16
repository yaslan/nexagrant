import { describe, expect, test, vi } from 'vitest';
import type { TenantTx } from '@/lib/db';
import { hideLeadContact, LEAD_CONTACT_HIDDEN } from './lead-contact-hide';

const NOW = new Date('2026-12-08T10:00:00.000Z');

function fakeTx(opts: { updated: number; exists: boolean }) {
  const updateMany = vi.fn(async () => ({ count: opts.updated }));
  const findFirst = vi.fn(async () => (opts.exists ? { id: 'lc1' } : null));
  const create = vi.fn(async () => ({}));
  const tx = { leadContact: { updateMany, findFirst }, auditEvent: { create } } as unknown as TenantTx;
  return { tx, updateMany, findFirst, create };
}

describe('hideLeadContact (NG-516 Faz 1)', () => {
  test('a visible person is hidden with reason admin_hidden and one audit row without personal data', async () => {
    const f = fakeTx({ updated: 1, exists: true });
    const result = await hideLeadContact(f.tx, 't1', 'u1', 'lc1', NOW);

    expect(result).toEqual({ status: 'hidden' });
    expect(f.updateMany).toHaveBeenCalledWith({
      where: { id: 'lc1', tenantId: 't1', deletedAt: null },
      data: { deletedAt: NOW, deletionReason: 'admin_hidden' },
    });
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.create).toHaveBeenCalledWith({
      data: { tenantId: 't1', actorId: 'u1', type: LEAD_CONTACT_HIDDEN, target: 'lc1', data: { reason: 'admin_hidden' } },
    });
    expect(LEAD_CONTACT_HIDDEN).toBe('lead_contact.hidden');
  });

  test('a second call finds the person already hidden: no second audit row', async () => {
    const f = fakeTx({ updated: 0, exists: true });
    expect(await hideLeadContact(f.tx, 't1', 'u1', 'lc1', NOW)).toEqual({ status: 'already_hidden' });
    expect(f.findFirst).toHaveBeenCalledWith({ where: { id: 'lc1', tenantId: 't1' }, select: { id: true } });
    expect(f.create).not.toHaveBeenCalled();
  });

  test('an unknown id, or another tenant’s person (the tenant filter misses it): not_found, no audit row', async () => {
    const f = fakeTx({ updated: 0, exists: false });
    expect(await hideLeadContact(f.tx, 't2', 'u1', 'lc1', NOW)).toEqual({ status: 'not_found' });
    expect(f.create).not.toHaveBeenCalled();
  });

  test('an id with a separator or wildcard is refused before the database is touched', async () => {
    const f = fakeTx({ updated: 1, exists: true });
    await expect(hideLeadContact(f.tx, 't1', 'u1', 'a,b', NOW)).rejects.toThrow();
    await expect(hideLeadContact(f.tx, 't1', 'u1', '*', NOW)).rejects.toThrow();
    expect(f.updateMany).not.toHaveBeenCalled();
  });
});
