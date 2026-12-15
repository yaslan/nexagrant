import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * NG-502 Ö-3 — the suppression check reads both targets, and without the secret it
 * refuses (fail closed). NG-502 Ö-1 — a lift voids the opt-outs written before it.
 * The database is replaced here; tests/email-opt-out.live.test.ts runs the same
 * checks against the real tables.
 */

const SECRET = 'unit-test-opt-out-secret-at-least-32-chars';
const state = vi.hoisted(() => ({
  secret: 'unit-test-opt-out-secret-at-least-32-chars' as string | null,
  optOut: null as { id: string } | null,
  lift: null as { createdAt: Date } | null,
}));
const findFirst = vi.hoisted(() =>
  vi.fn(async (args: { where: { type?: string; OR?: unknown[] } }) => (args.where.type === 'email.resubscribed' ? state.lift : state.optOut))
);
const create = vi.hoisted(() => vi.fn(async () => ({})));
const deleteMany = vi.hoisted(() => vi.fn(async () => ({ count: 1 })));
const executeRaw = vi.hoisted(() => vi.fn(async () => 0));
// NG-502 B-2: the database clock every new row is stamped with (clock_timestamp()).
const queryRaw = vi.hoisted(() => vi.fn(async () => [{ now: new Date('2026-12-10T10:00:00.000Z') }]));
const withSystemScope = vi.hoisted(() =>
  vi.fn(async (_p: string, _c: string, cb: (tx: unknown) => Promise<unknown>) =>
    cb({ auditEvent: { findFirst, create }, contactBlock: { deleteMany }, $executeRaw: executeRaw, $queryRaw: queryRaw })
  )
);

vi.mock('@/lib/system-scope', () => ({ withSystemScope }));
vi.mock('@/lib/db', () => ({ prisma: { $queryRaw: async () => [{ now: new Date() }] } }));
vi.mock('@/lib/env', () => ({ emailOptOutSecret: () => state.secret }));
vi.mock('@/lib/email/contact-block', () => ({ insertContactBlock: vi.fn() }));

const { isEmailOptedOut, liftOptOut, optedOutIn, recordOptOut } = await import('../opt-out-store');
const { emailOptOutHash, legacyEmailOptOutHash } = await import('../opt-out');

const SUBJECT = 'a'.repeat(64);

beforeEach(() => {
  state.secret = SECRET;
  state.optOut = null;
  state.lift = null;
  findFirst.mockClear();
  create.mockClear();
  deleteMany.mockClear();
  executeRaw.mockClear();
  withSystemScope.mockClear();
});

describe('isEmailOptedOut (NG-502 Ö-3)', () => {
  it('looks up the HMAC and the NG-42 SHA-256 of the address, for both tenant-scoped and platform-wide records', async () => {
    await isEmailOptedOut('a.person@example.invalid', 'tenant-1');

    const hmac = emailOptOutHash('a.person@example.invalid', SECRET);
    const legacy = legacyEmailOptOutHash('a.person@example.invalid');
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        OR: [
          { tenantId: null, type: 'email.unsubscribed', target: { in: [hmac, legacy] } },
          { tenantId: 'tenant-1', type: 'email.declined', target: { in: [hmac, legacy] } },
        ],
      },
      select: { id: true },
    });
  });

  it('is true when a record exists, false when none does', async () => {
    state.optOut = { id: 'a1' };
    expect(await isEmailOptedOut('a.person@example.invalid', 'tenant-1')).toBe(true);
    state.optOut = null;
    expect(await isEmailOptedOut('a.person@example.invalid', 'tenant-1')).toBe(false);
  });

  it('fails closed without the secret: reports opted out and reads nothing', async () => {
    state.secret = null;
    expect(await isEmailOptedOut('a.person@example.invalid', 'tenant-1')).toBe(true);
    expect(withSystemScope).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
  });
});

describe('optedOutIn (NG-54 claim under its lock, NG-502 Ö-3 targets)', () => {
  const tx = { auditEvent: { findFirst, create } } as unknown as Parameters<typeof optedOutIn>[0];

  it('reads both targets on the transaction it is given, without opening its own scope', async () => {
    state.optOut = { id: 'a1' };
    expect(await optedOutIn(tx, 'a.person@example.invalid', 'tenant-1')).toBe(true);
    const targets = [emailOptOutHash('a.person@example.invalid', SECRET), legacyEmailOptOutHash('a.person@example.invalid')];
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        OR: [
          { tenantId: null, type: 'email.unsubscribed', target: { in: targets } },
          { tenantId: 'tenant-1', type: 'email.declined', target: { in: targets } },
        ],
      },
      select: { id: true },
    });
    expect(withSystemScope).not.toHaveBeenCalled();
  });

  it('fails closed without the secret: blocked, and reads nothing', async () => {
    state.secret = null;
    expect(await optedOutIn(tx, 'a.person@example.invalid', 'tenant-1')).toBe(true);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('a failed read throws rather than answering "not opted out"', async () => {
    findFirst.mockRejectedValueOnce(new Error('connection lost'));
    await expect(optedOutIn(tx, 'a.person@example.invalid', 'tenant-1')).rejects.toThrow('connection lost');
  });
});

describe('NG-502 Ö-1: a lift voids the opt-outs written before it', () => {
  const tx = { auditEvent: { findFirst, create } } as unknown as Parameters<typeof optedOutIn>[0];
  const LIFTED_AT = new Date('2026-12-10T10:00:00.000Z');

  it('without a lift, the opt-out query has no time bound', async () => {
    await optedOutIn(tx, 'a.person@example.invalid', 'tenant-1');
    const call = findFirst.mock.calls.find(([a]) => a.where.type === undefined);
    expect(JSON.stringify(call?.[0].where)).not.toContain('createdAt');
  });

  it('with a lift, only opt-outs created after it still count', async () => {
    state.lift = { createdAt: LIFTED_AT };
    state.optOut = { id: 'later' };
    expect(await optedOutIn(tx, 'a.person@example.invalid', 'tenant-1')).toBe(true);
    const call = findFirst.mock.calls.find(([a]) => a.where.type === undefined);
    expect(call?.[0].where.OR).toEqual([
      expect.objectContaining({ tenantId: null, type: 'email.unsubscribed', createdAt: { gt: LIFTED_AT } }),
      expect.objectContaining({ tenantId: 'tenant-1', type: 'email.declined', createdAt: { gt: LIFTED_AT } }),
    ]);
  });

  it('liftOptOut deletes the ContactBlock row and writes one email.resubscribed row per target, never a delete on AuditEvent', async () => {
    const payload = { hash: emailOptOutHash('a.person@example.invalid', SECRET), legacyHash: legacyEmailOptOutHash('a.person@example.invalid'), subject: SUBJECT, issuedAt: Date.now() };
    await liftOptOut(payload);
    expect(deleteMany).toHaveBeenCalledWith({ where: { subjectHash: SUBJECT } });
    expect(create).toHaveBeenCalledTimes(2);
    for (const [args] of create.mock.calls as unknown as Array<[{ data: { tenantId: null; type: string } }]>) {
      expect(args.data).toMatchObject({ tenantId: null, type: 'email.resubscribed' });
    }
    expect(withSystemScope).toHaveBeenCalledWith('subject-scoped', 'email.opt-out.resubscribe', expect.any(Function));
  });

  it('recordOptOut writes again after a lift: a click on a voided opt-out is not taken as already recorded', async () => {
    state.lift = { createdAt: LIFTED_AT };
    state.optOut = null; // the old row is older than the lift, so the scoped lookup finds nothing
    await recordOptOut({ kind: 'unsubscribe', hash: emailOptOutHash('a.person@example.invalid', SECRET), source: 'invitation', tenantId: 'tenant-1', subject: SUBJECT });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: 'email.unsubscribed' }) }));
  });
});
