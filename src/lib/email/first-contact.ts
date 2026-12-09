import { createHmac } from 'node:crypto';

/**
 * NG-54 — the legal rules of a first message, as the lawyer answered them on 2026-12-08
 * (docs/agent-results/AVUKAT-2026-12-08-leed-gnd.md, questions 5, 6 and 7). No legal text
 * lives here, only the rules the answers set; the values come from configuration.
 *
 *   Q5: once ANY tenant has sent a person a first message, no OTHER tenant may send that
 *       person a first message for `first_contact_cooldown_days` (PlatformSetting, 14).
 *       The sender's own follow-ups are not first messages and are not checked. The answer
 *       to another tenant is only "wait": which tenant wrote is never revealed.
 *   Q6: "do not write to me" is indefinite and platform-wide, until the person lifts it.
 *       Stored as an HMAC of the address under CONTACT_SUBJECT_HASH_KEY, never the address.
 *   Q7: a first message carries five things: sender (organisation + person), where we got
 *       the person's data, purpose, a privacy-policy link and a one-click opt-out link.
 *       Without any of them it is neither saved as ready nor sent.
 *
 * Pure (no database): the store is src/lib/email/first-contact-store.ts.
 */

/** Separates this HMAC from every other use of the same key. */
const KEY_LABEL = 'fonbridge:contact-subject:v1';
const DAY_MS = 86_400_000;
/** Upper bound for the configured cooldown: a typo of 1400 must not silence a person for years. */
/** The longest cooldown the setting accepts. Also the age past which a FirstContact row is purged (NG-502 Ö-4). */
export const MAX_COOLDOWN_DAYS = 365;

/**
 * The address of a recipient, trimmed and lower-cased. Takes a bare address or a
 * `Name <address>` recipient, so the hash in a mail and the check before it cannot disagree
 * over how `to` was written. Shared with the NG-42 opt-out hash (./opt-out.ts).
 */
export function normalisedRecipientAddress(recipient: string): string {
  const address = /<([^<>]+)>\s*$/.exec(recipient)?.[1] ?? recipient;
  return address.trim().toLowerCase();
}

/**
 * HMAC-SHA256 of the normalised address (`Name <a@b>` and `A@B ` give the same value as
 * `a@b`). Keyed on purpose (lawyer Q6, technical note): a keyless hash of an address is
 * reversed with a dictionary of addresses. The key therefore must never rotate.
 */
export function contactSubjectHash(recipient: string, key: string): string {
  const derived = createHmac('sha256', key).update(KEY_LABEL).digest();
  return createHmac('sha256', derived).update(normalisedRecipientAddress(recipient), 'utf8').digest('hex');
}

/** The configured cooldown in whole days, or `null` when the setting is missing or not usable. */
export function parseCooldownDays(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < 1 || value > MAX_COOLDOWN_DAYS) return null;
  return value;
}

/** One earlier first message to the same person, as the ledger holds it. */
export interface FirstContactRecord {
  tenantId: string;
  sentAt: Date;
}

/**
 * Lawyer Q5: true when a tenant OTHER than `tenantId` sent this person a first message less
 * than `cooldownDays` days before `now`. A message from `tenantId` itself never counts, so the
 * sender's day 5/10/14 follow-ups and a second message of its own are not stopped here. A
 * record dated after `now` (clock skew) counts as inside the window. Exactly `cooldownDays`
 * after the other tenant's message the window is over.
 */
export function crossTenantCooldownActive(
  records: readonly FirstContactRecord[],
  tenantId: string,
  now: Date,
  cooldownDays: number
): boolean {
  const windowStart = now.getTime() - cooldownDays * DAY_MS;
  return records.some((r) => r.tenantId !== tenantId && r.sentAt.getTime() > windowStart);
}

/** Lawyer Q7: what a first message must carry. `sender` is split in its two parts. */
export const FIRST_MESSAGE_FIELDS = [
  'senderOrganization',
  'senderPerson',
  'dataSource',
  'purpose',
  'privacyPolicyUrl',
  'optOutUrl',
] as const;
export type FirstMessageField = (typeof FIRST_MESSAGE_FIELDS)[number];
export type FirstMessageFields = Partial<Record<FirstMessageField, string | null | undefined>>;

function isWebUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * The fields of lawyer Q7 that are missing, in {@link FIRST_MESSAGE_FIELDS} order. Blank text
 * is missing; the two links must also be http(s) URLs. An empty list = the message may be
 * saved as ready / sent. The i18n label of each is `FirstContact.fields.<field>`.
 */
export function missingFirstMessageFields(fields: FirstMessageFields): FirstMessageField[] {
  return FIRST_MESSAGE_FIELDS.filter((name) => {
    const value = fields[name]?.trim() ?? '';
    if (value === '') return true;
    if (name === 'privacyPolicyUrl' || name === 'optOutUrl') return !isWebUrl(value);
    return false;
  });
}

/** Why a first message may not go out. The i18n text of each is `FirstContact.refusal.<reason>`. */
export type FirstContactRefusal = 'blocked' | 'wait' | 'not-configured';
export type FirstContactCheck = { ok: true } | { ok: false; reason: FirstContactRefusal };
