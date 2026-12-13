import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * NG-552 Ö-1: `resubscribeBlocked` must run the same database reads for a blocked and an unblocked
 * address. The early return on a block used to skip the lift and opt-out reads, so a blocked
 * address answered faster and the timing revealed the block list. The database is replaced by a
 * counting transaction; the function under test is real.
 */

const SECRET = 'x'.repeat(40);
const SUBJECT = 'a'.repeat(64);
const EMAIL = 'a.person@example.invalid';

const state = vi.hoisted(() => ({
  /** A ContactBlock row exists for the subject. */
  block: false,
  /** An opt-out in force (the unsubscribe or decline row) exists for the address. */
  optOut: false,
}));

const counts = vi.hoisted(() => ({ contactBlockFindUnique: 0, liftedSinceFindFirst: 0, optOutFindFirst: 0 }));

const contactBlockFindUnique = vi.hoisted(() =>
  vi.fn(async () => {
    counts.contactBlockFindUnique += 1;
    return state.block ? { subjectHash: SUBJECT } : null;
  })
);
const auditFindFirst = vi.hoisted(() =>
  vi.fn(async (args: { where: { OR?: unknown } }) => {
    // The block-or-opt-out read carries an OR; the lift read (liftedSince) does not.
    if (args.where.OR !== undefined) {
      counts.optOutFindFirst += 1;
      return state.optOut ? { id: 'opt-out' } : null;
    }
    counts.liftedSinceFindFirst += 1;
    return null;
  })
);
const withSystemScope = vi.hoisted(() =>
  vi.fn(async (_p: string, _c: string, cb: (tx: unknown) => Promise<unknown>) =>
    cb({ contactBlock: { findUnique: contactBlockFindUnique }, auditEvent: { findFirst: auditFindFirst } })
  )
);

vi.mock('@/lib/system-scope', () => ({ withSystemScope }));
vi.mock('@/lib/db', () => ({ prisma: { $queryRaw: async () => [{ now: new Date() }] } }));
vi.mock('@/lib/env', () => ({ emailOptOutSecret: () => SECRET }));
vi.mock('@/lib/email/contact-block', () => ({ insertContactBlock: vi.fn() }));

const { resubscribeBlocked } = await import('../opt-out-store');

/** Runs the check once and returns the answer with the reads it made. */
async function run(): Promise<{ answer: boolean; reads: typeof counts }> {
  counts.contactBlockFindUnique = 0;
  counts.liftedSinceFindFirst = 0;
  counts.optOutFindFirst = 0;
  const answer = await resubscribeBlocked(EMAIL, SUBJECT);
  return { answer, reads: { ...counts } };
}

beforeEach(() => {
  state.block = false;
  state.optOut = false;
  for (const m of [contactBlockFindUnique, auditFindFirst, withSystemScope]) m.mockClear();
});

describe('NG-552 Ö-1: a blocked and an unblocked address run the same reads', () => {
  it('the same three reads, and the same number of each, whether or not the address is blocked', async () => {
    const clean = await run();

    state.block = true;
    const blocked = await run();

    expect(clean.answer).toBe(false);
    expect(blocked.answer).toBe(true);
    expect(blocked.reads).toEqual(clean.reads);
    expect(clean.reads).toEqual({ contactBlockFindUnique: 1, liftedSinceFindFirst: 1, optOutFindFirst: 1 });
  });

  it('a blocked address still reads the lift and the opt-out (the auditEvent lookup runs)', async () => {
    state.block = true;
    const blocked = await run();
    expect(blocked.reads.liftedSinceFindFirst).toBe(1);
    expect(blocked.reads.optOutFindFirst).toBe(1);
    expect(auditFindFirst).toHaveBeenCalledTimes(2);
  });

  it('an opt-out in force, with no block, answers true', async () => {
    state.optOut = true;
    const result = await run();
    expect(result.answer).toBe(true);
    expect(result.reads).toEqual({ contactBlockFindUnique: 1, liftedSinceFindFirst: 1, optOutFindFirst: 1 });
  });

  it('nothing in force answers false', async () => {
    const result = await run();
    expect(result.answer).toBe(false);
  });
});
