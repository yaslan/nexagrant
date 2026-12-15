import { z } from 'zod';

import {
  FIRST_MESSAGE_FIELDS,
  type FirstMessageField,
} from './first-contact';

/**
 * NG-511 — the settings door for lawyer Q7 (`Tenant.settings.firstContact`).
 *
 * The five sendable parts are the ones `first-message-control.ts` reads: every Q7 field except
 * `optOutUrl`, which the server creates (withOptOut). The names come from `FIRST_MESSAGE_FIELDS`
 * in ./first-contact.ts; nothing here re-declares them as text, so a rename there fails the
 * type check below instead of silently dropping a field.
 *
 * Pure (no database): the server action is src/app/[locale]/(app)/[workspace]/settings/first-message/actions.ts.
 */

export type SendableFirstMessageField = Exclude<FirstMessageField, 'optOutUrl'>;

/** Upper bounds: a first message is one screen of text, not a document. */
const MAX_NAME = 200;
const MAX_PURPOSE = 500;
const MAX_URL = 2048;

const text = (max: number) => z.string().trim().min(1).max(max);

/** Lawyer Q7 asks for a privacy-policy link a person can open; only `https` is accepted here. */
const httpsUrl = z
  .string()
  .trim()
  .min(1)
  .max(MAX_URL)
  .refine((value) => {
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  }, 'https-url');

export const FirstContactSettingsSchema = z
  .object({
    senderOrganization: text(MAX_NAME),
    senderPerson: text(MAX_NAME),
    dataSource: text(MAX_PURPOSE),
    purpose: text(MAX_PURPOSE),
    privacyPolicyUrl: httpsUrl,
  })
  .strict();

export type FirstContactSettings = z.infer<typeof FirstContactSettingsSchema>;

// Compile-time guard: the schema keys are exactly the sendable Q7 fields, no more, no fewer.
type SchemaKeyMismatch =
  | Exclude<keyof FirstContactSettings, SendableFirstMessageField>
  | Exclude<SendableFirstMessageField, keyof FirstContactSettings>;
const schemaMatchesQ7: [SchemaKeyMismatch] extends [never] ? true : false = true;
void schemaMatchesQ7;

/** The sendable field names, in the order of `FIRST_MESSAGE_FIELDS` (for the form and the audit). */
export const SENDABLE_FIRST_MESSAGE_FIELDS: readonly SendableFirstMessageField[] = FIRST_MESSAGE_FIELDS.filter(
  (name): name is SendableFirstMessageField => name !== 'optOutUrl'
);

/**
 * The settings JSON with `firstContact` replaced by the five parts. Every other key of the tenant's
 * settings (scoringWeights, gateRules, aiRegion, ...) is kept as it was.
 */
export function withFirstContact(settings: unknown, fields: FirstContactSettings): Record<string, unknown> {
  const base = settings && typeof settings === 'object' && !Array.isArray(settings) ? (settings as Record<string, unknown>) : {};
  return { ...base, firstContact: { ...fields } };
}
