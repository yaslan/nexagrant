/**
 * NG-577: how long a send claim is trusted. A SENDING step older than this has no worker behind it
 * any more: one send waits at most a minute (outreach-send.ts). In its own file because the screen's
 * read side (outreach-calendar.ts) asks the same question as the sweep.
 */
export const SEND_CLAIM_LEASE_MS = 15 * 60_000;

/** True for a SENDING step whose claim ran out (or, against the rules, carries no time). */
export function isAbandonedSend(row: { status: string; sendClaimedAt?: Date | null }, now: Date): boolean {
  if (row.status !== 'SENDING') return false;
  return !row.sendClaimedAt || row.sendClaimedAt.getTime() <= now.getTime() - SEND_CLAIM_LEASE_MS;
}
