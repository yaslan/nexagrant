import { withTenant } from '@/lib/db';
import {
  FIRST_MESSAGE_FIELDS,
  missingFirstMessageFields,
  type FirstMessageField,
  type FirstMessageFields,
} from '@/lib/email/first-contact';
import { readFirstMessageSendEnabled } from '@/lib/email/first-message-send-setting';
import { asRole, can } from '@/lib/rbac';

/**
 * NG-97 — what the consortium page needs to show the app's own first-message send.
 *
 * - `enabled`: the switch `first_message_send_enabled` (read on the server, default OFF).
 *   When it is off, the page shows no send control (the mailto draft is used instead; NG-525).
 * - `fields`: lawyer Q7 parts from `Tenant.settings.firstContact` (a JSON object of the five
 *   sendable parts). There is no settings screen for them yet, so a tenant without them gets
 *   `missing` and a closed send button that names what is missing.
 *
 * The opt-out link is not read from settings: the server creates it (withOptOut), so it is
 * excluded from `missing` here.
 */
export interface FirstMessageControl {
  enabled: boolean;
  /**
   * NG-524: the role may send a first message (`send_first_message`, the same door the send route
   * checks). False → the screen shows a "no permission" line instead of the send form.
   */
  canSend: boolean;
  fields: FirstMessageFields | null;
  missing: FirstMessageField[];
}

const SENDABLE_FIELDS = FIRST_MESSAGE_FIELDS.filter((name) => name !== 'optOutUrl');

/** The role door of the first-message send (src/lib/rbac.ts). A role outside the enum gets false. */
export function canSendFirstMessage(role: string | null | undefined): boolean {
  return can(asRole(role), 'send_first_message');
}

export function firstContactFieldsFromSettings(settings: unknown): FirstMessageFields | null {
  if (!settings || typeof settings !== 'object') return null;
  const block = (settings as Record<string, unknown>).firstContact;
  if (!block || typeof block !== 'object') return null;
  const out: FirstMessageFields = {};
  for (const name of SENDABLE_FIELDS) {
    const value = (block as Record<string, unknown>)[name];
    if (typeof value === 'string') out[name] = value;
  }
  return out;
}

/**
 * NG-525: the Q7 parts are read whatever the switch says. The mailto draft (switch off) needs them
 * too: a missing part closes its link (FirstMessageDelivery), so `missing` must be known in both modes.
 */
export async function loadFirstMessageControl(
  tenantId: string,
  role: string | null | undefined,
): Promise<FirstMessageControl> {
  const canSend = canSendFirstMessage(role);
  const enabled = await readFirstMessageSendEnabled();

  const row = await withTenant(tenantId, (tx) =>
    tx.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } })
  );
  const fields = firstContactFieldsFromSettings(row?.settings);
  const missing = missingFirstMessageFields(fields ?? {}).filter((name) => name !== 'optOutUrl');
  return { enabled, canSend, fields, missing };
}
