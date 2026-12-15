import { describe, expect, it } from 'vitest';

import { emailOptOutHash, optOutCopyKey, optOutDoneKind, signOptOutToken } from '../opt-out';

/**
 * NG-542: the opt-out result page takes its kind from the SIGNED token. The `k` parameter is not
 * signed; editing it must not change the copy. Old links (k + t) keep working.
 */

const secret = 'test-secret-at-least-thirty-two-characters';
const hash = emailOptOutHash('a@example.invalid', secret);

function tokenOf(kind: 'unsubscribe' | 'decline', source: 'invitation' | 'first-message' = 'invitation'): string {
  return signOptOutToken({ kind, hash, source, tenantId: 't1' }, secret);
}

describe('optOutDoneKind (NG-542)', () => {
  it('reads the kind from the signed token: decline token → decline copy', () => {
    const kind = optOutDoneKind({ status: 'done', t: tokenOf('decline') }, secret);
    expect(kind).toBe('decline');
    expect(optOutCopyKey(kind!, 'invitation')).toBe('decline');
  });

  it('reads the kind from the signed token: unsubscribe token → unsubscribe copy', () => {
    const kind = optOutDoneKind({ status: 'done', t: tokenOf('unsubscribe') }, secret);
    expect(kind).toBe('unsubscribe');
    expect(optOutCopyKey(kind!, 'invitation')).toBe('unsubscribe');
  });

  it('ignores a hand-edited k: decline token with k=u still shows the decline kind', () => {
    const t = tokenOf('decline');
    expect(optOutDoneKind({ status: 'done', k: 'u', t }, secret)).toBe('decline');
    expect(optOutDoneKind({ status: 'done', k: 'unsubscribe', t }, secret)).toBe('decline');
  });

  it('function-level guard: optOutDoneKind ignores a hand-edited k (unsubscribe token with k=d stays unsubscribe)', () => {
    const t = tokenOf('unsubscribe');
    expect(optOutDoneKind({ status: 'done', k: 'decline', t }, secret)).toBe('unsubscribe');
    expect(optOutDoneKind({ status: 'done', k: 'd', t }, secret)).toBe('unsubscribe');
  });

  it('old links with k and a valid token keep working (k value irrelevant)', () => {
    const t = tokenOf('decline', 'first-message');
    const kind = optOutDoneKind({ status: 'done', k: 'decline', t }, secret);
    expect(kind).toBe('decline');
    expect(optOutCopyKey(kind!, 'first-message')).toBe('stopOrg');
  });

  it('k alone, without a valid token, does not produce a result page', () => {
    expect(optOutDoneKind({ status: 'done', k: 'decline' }, secret)).toBeNull();
    expect(optOutDoneKind({ status: 'done', k: 'decline', t: 'forged.token' }, secret)).toBeNull();
  });

  it('a token signed with another secret is rejected', () => {
    const forged = signOptOutToken({ kind: 'decline', hash, source: 'invitation', tenantId: 't1' }, 'another-secret-at-least-thirty-two-chars');
    expect(optOutDoneKind({ status: 'done', t: forged }, secret)).toBeNull();
  });

  it('no result page unless status=done, and no kind without a secret', () => {
    const t = tokenOf('decline');
    expect(optOutDoneKind({ t }, secret)).toBeNull();
    expect(optOutDoneKind({ status: 'pending', t }, secret)).toBeNull();
    expect(optOutDoneKind({ status: 'done', t }, null)).toBeNull();
  });
});
