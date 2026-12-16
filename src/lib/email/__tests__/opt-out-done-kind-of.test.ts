import { describe, expect, it } from 'vitest';

import { emailOptOutHash, optOutDoneKindOf, signOptOutToken, verifyOptOutToken, type VerifiedOptOutPayload } from '../opt-out';

/**
 * NG-558: `optOutDoneKindOf` takes only a `VerifiedOptOutPayload` (the branded type that
 * `verifyOptOutToken` returns). The compile-time check below is part of the test: `pnpm typecheck`
 * fails if the hand-built object stops being rejected (an unused `@ts-expect-error` is an error).
 */

const secret = 'test-secret-at-least-thirty-two-characters';
const hash = emailOptOutHash('a@example.invalid', secret);
const done = { status: 'done' } as const;

function verifiedOf(kind: 'unsubscribe' | 'decline'): VerifiedOptOutPayload {
  const verified = verifyOptOutToken(signOptOutToken({ kind, hash, source: 'invitation', tenantId: 't1' }, secret), secret);
  if (!verified) throw new Error('fixture token must verify');
  return verified;
}

describe('optOutDoneKindOf (NG-558)', () => {
  it('status gate: no result page unless status=done, even with a verified token', () => {
    const verified = verifiedOf('decline');
    expect(optOutDoneKindOf({}, verified)).toBeNull();
    expect(optOutDoneKindOf({ status: 'pending' }, verified)).toBeNull();
    expect(optOutDoneKindOf({ status: ['done'] }, verified)).toBeNull();
  });

  it('null payload (no token, or an invalid one) gives no kind, even with status=done', () => {
    expect(optOutDoneKindOf(done, null)).toBeNull();
  });

  it('with status=done the kind is the verified token\'s kind', () => {
    expect(optOutDoneKindOf(done, verifiedOf('decline'))).toBe('decline');
    expect(optOutDoneKindOf(done, verifiedOf('unsubscribe'))).toBe('unsubscribe');
  });

  it('a verified token from another secret is not accepted by the verifier, so it never reaches the function', () => {
    const forged = signOptOutToken({ kind: 'decline', hash, source: 'invitation', tenantId: 't1' }, 'another-secret-at-least-thirty-two-chars');
    expect(verifyOptOutToken(forged, secret)).toBeNull();
  });

  it('type: a hand-built payload is rejected at compile time (no cast, no bypass)', () => {
    const handBuilt = { kind: 'decline' as const, hash, source: 'invitation' as const, tenantId: 't1' };
    // @ts-expect-error NG-558: a plain object is not a VerifiedOptOutPayload; only verifyOptOutToken makes one.
    const kind = optOutDoneKindOf(done, handBuilt);
    expect(typeof kind === 'string' || kind === null).toBe(true);
  });
});
