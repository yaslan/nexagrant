import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * NG-502 Ö-3 — the suppression check reads both targets, and without the secret it
 * refuses (fail closed). The database is replaced here; tests/email-opt-out.live.test.ts
 * runs the same check against the real tables.
 */

const SECRET = 'unit-test-opt-out-secret-at-least-32-chars';
const state = vi.hoisted(() => ({ secret: 'unit-test-opt-out-secret-at-least-32-chars' as string | null }));
const findFirst = vi.hoisted(() => vi.fn(async () => null as { id: string } | null));
const withSystemScope = vi.hoisted(() => vi.fn(async (_p: string, _c: string, cb: (tx: unknown) => Promise<unknown>) => cb({ auditEvent: { findFirst } })));

vi.mock('@/lib/system-scope', () => ({ withSystemScope }));
vi.mock('@/lib/env', () => ({ emailOptOutSecret: () => state.secret }));
vi.mock('@/lib/email/contact-block', () => ({ insertContactBlock: vi.fn() }));

const { isEmailOptedOut, optedOutIn } = await import('../opt-out-store');
const { emailOptOutHash, legacyEmailOptOutHash } = await import('../opt-out');

beforeEach(() => {
  state.secret = SECRET;
  findFirst.mockClear();
  findFirst.mockResolvedValue(null);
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
    findFirst.mockResolvedValueOnce({ id: 'a1' });
    expect(await isEmailOptedOut('a.person@example.invalid', 'tenant-1')).toBe(true);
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
  const tx = { auditEvent: { findFirst } } as unknown as Parameters<typeof optedOutIn>[0];

  it('reads both targets on the transaction it is given, without opening its own scope', async () => {
    findFirst.mockResolvedValueOnce({ id: 'a1' });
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
