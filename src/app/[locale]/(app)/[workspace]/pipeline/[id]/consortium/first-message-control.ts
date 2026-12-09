import { withTenant } from '@/lib/db';
import {
  FIRST_MESSAGE_FIELDS,
  missingFirstMessageFields,
  type FirstMessageField,
  type FirstMessageFields,
} from '@/lib/email/first-contact';
import { readFirstMessageSendEnabled } from '@/lib/email/first-message-send-setting';

/**
 * NG-97 — what the consortium page needs to show the app's own first-message send.
 *
 * - `enabled`: the switch `first_message_send_enabled` (read on the server, default OFF).
 *   When it is off, nothing else is read and the page shows no send control.
 * - `fields`: lawyer Q7 parts from `Tenant.settings.firstContact` (a JSON object of the five
 *   sendable parts). There is no settings screen for them yet, so a tenant without them gets
 *   `missing` and a closed send button that names what is missing.
 *
 * The opt-out link is not read from settings: the server creates it (withOptOut), so it is
 * excluded from `missing` here.
 */
export interface FirstMessageControl {
  enabled: boolean;
  fields: FirstMessageFields | null;
  missing: FirstMessageField[];
}

const SENDABLE_FIELDS = FIRST_MESSAGE_FIELDS.filter((name) => name !== 'optOutUrl');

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

export async function loadFirstMessageControl(tenantId: string): Promise<FirstMessageControl> {
  const enabled = await readFirstMessageSendEnabled();
  if (!enabled) return { enabled: false, fields: null, missing: [] };

  const row = await withTenant(tenantId, (tx) =>
    tx.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } })
  );
  const fields = firstContactFieldsFromSettings(row?.settings);
  const missing = missingFirstMessageFields(fields ?? {}).filter((name) => name !== 'optOutUrl');
  return { enabled: true, fields, missing };
}
