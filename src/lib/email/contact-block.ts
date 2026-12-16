import type { SystemTx } from '@/lib/system-scope';

/**
 * NG-54 — the one writer of `ContactBlock` rows, shared by the opt-out link
 * (src/lib/email/opt-out-store.ts) and the first-contact store, so neither imports the other.
 * Takes the caller's system-scope transaction: the block is written in the same transaction
 * as the record that asked for it.
 */

/** Which path recorded a block. A fixed identifier, never free text. */
export type ContactBlockSource = 'opt-out-link' | 'manual';

const SUBJECT_HASH = /^[0-9a-f]{64}$/;

/** Records the block once; a second call adds nothing (INSERT … ON CONFLICT DO NOTHING). */
export async function insertContactBlock(tx: SystemTx, subjectHash: string, source: ContactBlockSource): Promise<void> {
  if (!SUBJECT_HASH.test(subjectHash)) throw new Error('insertContactBlock: subjectHash is not an HMAC-SHA256 hex digest');
  await tx.contactBlock.createMany({ data: [{ subjectHash, source }], skipDuplicates: true });
}
