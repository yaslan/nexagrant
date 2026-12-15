import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * NG-502 B-2 (one clock, strictly ordered rows), D-3 (lift tokens: iat, 30-day life, replay and
 * supersede), D-4 (no AuditEvent row when there is nothing to lift). The database is replaced
 * here, so each case sets the rows the database would return; the live twin is
 * tests/email-opt-out.live.test.ts.
 */

const SECRET = 'unit-test-opt-out-secret-at-least-32-chars';
const DAY_MS = 24 * 60 * 60 * 1000;

const state = vi.hoisted(() => ({
  optOut: null as { id: string } | null,
  lift: null as { createdAt: Date } | null,
  /** Newest opt-out-state row (opt-out or lift) of the target: the `orderBy createdAt desc` read. */
  newest: null as Date | null,
  /** The database clock (`clock_timestamp()`). */
  clock: new Date('2026-12-10T10:00:00.000Z'),
  /** A lift that already used this token (`data.issuedAt` equal). */
  replayed: false,
  /** Rows the ContactBlock delete removes. */
  blockCount: 1,
}));

const findFirst = vi.hoisted(() =>
  vi.fn(async (args: { where: { type?: unknown; data?: unknown } }) => {
    if (args.where.data !== undefined) return state.replayed ? { id: 'replayed' } : null;
    if (typeof args.where.type === 'object') return state.newest ? { createdAt: state.newest } : null;
    if (args.where.type === 'email.resubscribed') return state.lift;
    return state.optOut;
  })
);
const create = vi.hoisted(() => vi.fn(async () => ({})));
const deleteMany = vi.hoisted(() => vi.fn(async () => ({ count: state.blockCount })));
const executeRaw = vi.hoisted(() => vi.fn(async () => 0));
const queryRaw = vi.hoisted(() => vi.fn(async () => [{ now: state.clock }]));
const withSystemScope = vi.hoisted(() =>
  vi.fn(async (_p: string, _c: string, cb: (tx: unknown) => Promise<unknown>) =>
    cb({ auditEvent: { findFirst, create }, contactBlock: { deleteMany }, $executeRaw: executeRaw, $queryRaw: queryRaw })
  )
);

vi.mock('@/lib/system-scope', () => ({ withSystemScope }));
vi.mock('@/lib/db', () => ({ prisma: { $queryRaw: async () => [{ now: state.clock }] } }));
vi.mock('@/lib/env', () => ({ emailOptOutSecret: () => SECRET }));
vi.mock('@/lib/email/contact-block', () => ({ insertContactBlock: vi.fn() }));

const { liftOptOut, monotonicAfter, recordOptOut, resubscribeIssuedAt } = await import('../opt-out-store');
const { emailOptOutHash, legacyEmailOptOutHash, resubscribePayloadFor, signOptOutToken, signResubscribeToken, verifyResubscribeToken, RESUBSCRIBE_MAX_AGE_MS, RESUBSCRIBE_CLOCK_SKEW_MS } =
  await import('../opt-out');

/** The AuditEvent rows written so far, in call order. */
const written = () => (create.mock.calls as unknown as Array<[{ data: { createdAt: Date } }]>).map(([args]) => args.data);

const EMAIL = 'a.person@example.invalid';
const SUBJECT = 'a'.repeat(64);
const HASH = emailOptOutHash(EMAIL, SECRET);
const LEGACY = legacyEmailOptOutHash(EMAIL);
const T = new Date('2026-12-10T10:00:00.000Z');

beforeEach(() => {
  state.optOut = null;
  state.lift = null;
  state.newest = null;
  state.clock = T;
  state.replayed = false;
  state.blockCount = 1;
  for (const m of [findFirst, create, deleteMany, executeRaw, queryRaw, withSystemScope]) m.mockClear();
});

describe('NG-502 B-2: one clock, rows strictly ordered', () => {
  it('monotonicAfter keeps the database clock when it is after the newest row', () => {
    expect(monotonicAfter(T, new Date(T.getTime() - 5))).toEqual(T);
    expect(monotonicAfter(T, null)).toEqual(T);
  });

  it('monotonicAfter puts a row 1 ms after the newest one when the clock is equal or behind (a tie cannot happen)', () => {
    expect(monotonicAfter(T, T).getTime()).toBe(T.getTime() + 1);
    expect(monotonicAfter(T, new Date(T.getTime() + 40)).getTime()).toBe(T.getTime() + 41);
  });

  it('recordOptOut stamps the database clock, not the application clock', async () => {
    await recordOptOut({ kind: 'unsubscribe', hash: HASH, source: 'invitation', tenantId: 'tenant-1', subject: SUBJECT });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ createdAt: T }) }));
  });

  it('an opt-out written in the same millisecond as a lift still counts after it (equal clocks are ordered)', async () => {
    state.newest = T; // the lift row already has this instant
    await recordOptOut({ kind: 'unsubscribe', hash: HASH, source: 'invitation', tenantId: 'tenant-1', subject: SUBJECT });
    expect(written()[0]?.createdAt.getTime()).toBe(T.getTime() + 1);
  });

  it('liftOptOut stamps both target rows with one instant, after the newest row of either target', async () => {
    state.optOut = { id: 'old' };
    state.newest = new Date(T.getTime() + 7);
    // Signed at the newest row's instant (not before it): a token signed earlier is stale by design.
    expect(await liftOptOut(resubscribePayloadFor(EMAIL, SUBJECT, SECRET, T.getTime() + 7))).toBe('lifted');
    expect(written().map((d) => d.createdAt.getTime())).toEqual([T.getTime() + 8, T.getTime() + 8]);
  });
});

describe('NG-502 D-4: nothing to lift writes nothing', () => {
  it('no ContactBlock and no opt-out in force: outcome nothing, no AuditEvent row', async () => {
    state.blockCount = 0;
    expect(await liftOptOut(resubscribePayloadFor(EMAIL, SUBJECT, SECRET, T.getTime()))).toBe('nothing');
    expect(create).not.toHaveBeenCalled();
  });

  it('a ContactBlock alone is lifted (the block list changed, so the lift is recorded)', async () => {
    state.blockCount = 1;
    expect(await liftOptOut(resubscribePayloadFor(EMAIL, SUBJECT, SECRET, T.getTime()))).toBe('lifted');
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('an opt-out in force with no block is lifted', async () => {
    state.blockCount = 0;
    state.optOut = { id: 'unsub' };
    expect(await liftOptOut(resubscribePayloadFor(EMAIL, SUBJECT, SECRET, T.getTime()))).toBe('lifted');
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('a second lift with a fresh token after the first one finds nothing and writes nothing', async () => {
    state.blockCount = 0;
    state.optOut = null;
    expect(await liftOptOut(resubscribePayloadFor(EMAIL, SUBJECT, SECRET, T.getTime() + 1))).toBe('nothing');
    expect(create).not.toHaveBeenCalled();
  });
});

describe('NG-502 D-3: a lift token is single-use and cannot undo a later opt-out', () => {
  it('the same token a second time is stale: its issuance was already used', async () => {
    state.replayed = true;
    expect(await liftOptOut(resubscribePayloadFor(EMAIL, SUBJECT, SECRET, T.getTime()))).toBe('stale');
    expect(deleteMany).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('a token signed before the newest opt-out of the address is stale and lifts nothing', async () => {
    state.newest = new Date(T.getTime() + 1000); // an opt-out written after the token was signed
    state.optOut = { id: 'later' };
    expect(await liftOptOut(resubscribePayloadFor(EMAIL, SUBJECT, SECRET, T.getTime()))).toBe('stale');
    expect(deleteMany).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('a token signed at the same instant as the newest row is not stale', async () => {
    state.newest = T;
    expect(await liftOptOut(resubscribePayloadFor(EMAIL, SUBJECT, SECRET, T.getTime()))).toBe('lifted');
  });

  it('a token is refused after 30 days, accepted at exactly 30 days', () => {
    const payload = resubscribePayloadFor(EMAIL, SUBJECT, SECRET, T.getTime());
    const token = signResubscribeToken(payload, SECRET);
    expect(RESUBSCRIBE_MAX_AGE_MS).toBe(30 * DAY_MS);
    expect(verifyResubscribeToken(token, SECRET, T.getTime() + RESUBSCRIBE_MAX_AGE_MS)).toMatchObject({ issuedAt: T.getTime() });
    expect(verifyResubscribeToken(token, SECRET, T.getTime() + RESUBSCRIBE_MAX_AGE_MS + 1)).toBeNull();
  });

  it('a token signed in the future beyond the clock skew is refused; within it is accepted', () => {
    const ahead = signResubscribeToken(resubscribePayloadFor(EMAIL, SUBJECT, SECRET, T.getTime() + RESUBSCRIBE_CLOCK_SKEW_MS + 1), SECRET);
    expect(verifyResubscribeToken(ahead, SECRET, T.getTime())).toBeNull();
    const near = signResubscribeToken(resubscribePayloadFor(EMAIL, SUBJECT, SECRET, T.getTime() + RESUBSCRIBE_CLOCK_SKEW_MS), SECRET);
    expect(verifyResubscribeToken(near, SECRET, T.getTime())).not.toBeNull();
  });

  it('a token without an issuance time (signed before D-3) is refused', () => {
    // JSON.stringify drops an undefined field, so the wire body has no `i`.
    const legacy = signResubscribeToken({ ...resubscribePayloadFor(EMAIL, SUBJECT, SECRET, T.getTime()), issuedAt: undefined as unknown as number }, SECRET);
    expect(verifyResubscribeToken(legacy, SECRET, T.getTime())).toBeNull();
  });

  it('an opt-out token is not a lift token, and a lift token is not an opt-out token', () => {
    const optOutToken = signOptOutToken({ kind: 'unsubscribe', hash: HASH, source: 'invitation', tenantId: 'tenant-1', subject: SUBJECT }, SECRET);
    expect(verifyResubscribeToken(optOutToken, SECRET, T.getTime())).toBeNull();
    const lift = signResubscribeToken(resubscribePayloadFor(EMAIL, SUBJECT, SECRET, T.getTime()), SECRET);
    expect(verifyResubscribeToken(lift, SECRET, T.getTime())).toMatchObject({ hash: HASH, legacyHash: LEGACY });
  });
});

describe('NG-552 Ö-R2: a lift token is never issued before the database clock', () => {
  it('the application clock behind the database clock: the issuance time is at least the database time', async () => {
    state.clock = T;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T.getTime() - 60_000));
    try {
      const issuedAt = await resubscribeIssuedAt();
      expect(issuedAt).toBeGreaterThanOrEqual(T.getTime());
      const payload = resubscribePayloadFor(EMAIL, SUBJECT, SECRET, issuedAt);
      expect(payload.issuedAt).toBeGreaterThanOrEqual(T.getTime());
      // The token is valid at the database instant (not stale by its own clock).
      expect(verifyResubscribeToken(signResubscribeToken(payload, SECRET), SECRET, T.getTime())).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('the application clock ahead of the database clock: the application time is kept (no earlier value)', async () => {
    state.clock = T;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T.getTime() + 60_000));
    try {
      expect(await resubscribeIssuedAt()).toBe(T.getTime() + 60_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
