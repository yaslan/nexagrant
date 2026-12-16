import type { OutreachCalendarDay, OutreachCalendarLine } from './server/outreach-calendar';

/**
 * NG-577 B2: whether the "unconfirmed send" hint is shown. The hint names both buttons ("I sent it" and
 * "Back to draft"), so it shows only when both are on screen for this user.
 *
 * - An abandoned SENDING row is markable but not draftable (its DB status is not SEND_UNCONFIRMED until
 *   the hourly sweep runs): no hint, the row keeps its line label and the "I sent it" button.
 * - A closed series or a declined seat offers neither button: no hint, the line label still says the send
 *   could not be confirmed.
 * - A user without the mark permission sees no buttons: no hint.
 *
 * Kept in its own file with type-only imports: the client component imports it, and the server
 * calendar module pulls node:crypto, which must not reach the client bundle.
 */
export function showsUnconfirmedHint(
  line: OutreachCalendarLine,
  canMark: boolean,
  day: Pick<OutreachCalendarDay, 'markable' | 'draftable'>,
): boolean {
  return line === 'SEND_UNCONFIRMED' && canMark && day.markable && day.draftable;
}
