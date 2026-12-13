import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { escapeHtml } from '@/lib/feedback/digest';
import { emailOptOutSecret } from '@/lib/env';
import type { MailMessage } from './mailer';
import { contactSubjectHash, normalisedRecipientAddress } from './first-contact';
import trMessages from '../../../messages/tr.json';
import enMessages from '../../../messages/en.json';

/**
 * The opt-out of a first message (NG-42): the `List-Unsubscribe` header and the
 * two links in the body. "First message" is a mail the recipient did not ask
 * for and has no account behind, so nothing here can hang off a user row; the
 * recipient is known by a hash of the address alone.
 *
 * Two different things a recipient can say:
 *   - `unsubscribe`: no more first messages from this platform, from anyone;
 *   - `decline`: not from this organisation; another one may still write.
 *
 * The link is a stateless signed token, so issuing one writes nothing. It does
 * not expire: an opt-out link in an old mail still has to work.
 *
 * Pure (no database), so the mail renderers and scripts can use it. The record
 * itself: src/lib/email/opt-out-store.ts.
 */

export type OptOutKind = 'unsubscribe' | 'decline';
/** Which mail carried the link. A fixed identifier, never free text. */
export type OptOutSource = 'invitation' | 'beta-invite' | 'first-message';

export interface OptOutPayload {
  kind: OptOutKind;
  /** {@link emailOptOutHash} of the recipient (or, on a link issued before NG-502, {@link legacyEmailOptOutHash}). */
  hash: string;
  source: OptOutSource;
  /** The organisation the mail was sent for. */
  tenantId: string;
  /**
   * NG-54: the recipient's HMAC (src/lib/email/first-contact.ts contactSubjectHash), carried
   * only by an unsubscribe link and only when CONTACT_SUBJECT_HASH_KEY is set. The route has
   * no address, so this is how an unsubscribe reaches the platform-wide `ContactBlock` list.
   * Absent on links issued before NG-54; those still work through the AuditEvent record.
   */
  subject?: string;
}

interface WireBody {
  v: 1;
  k: 'u' | 'd';
  h: string;
  s: OptOutSource;
  t: string;
  /** NG-54, optional: {@link OptOutPayload.subject}. */
  b?: string;
}

/** Separates this token's key from every other use of the same secret. */
const KEY_LABEL = 'fonbridge:email-opt-out:v1';
const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** An HMAC-SHA256 digest is 32 bytes = 43 base64url characters. */
const SIG_LENGTH = 43;
const MAX_TOKEN_LENGTH = 600;
const SOURCES: readonly OptOutSource[] = ['invitation', 'beta-invite', 'first-message'];
const HEX64 = /^[0-9a-f]{64}$/;

/** Separates the address-hash key from the token key and from every other HMAC of the same secret. */
const TARGET_LABEL = 'fonbridge:email-opt-out-target:v1';

/**
 * HMAC-SHA256 of the normalised address under the opt-out secret, as
 * `AuditEvent.target` (NG-502 Ö-3). Replaces the keyless SHA-256 of NG-42: an
 * address hash without a key can be recomputed from any address list, so anyone
 * holding the table could test which addresses opted out.
 *
 * Takes a bare address or a `Name <address>` recipient and hashes the address
 * either way, so the token in a mail and the suppression check before it
 * cannot disagree over how `to` was written.
 *
 * The secret is EMAIL_OPTOUT_SECRET (or AUTH_SECRET when unset). Rotating it
 * makes every HMAC opt-out unreachable: keep it fixed, as CONTACT_SUBJECT_HASH_KEY.
 */
export function emailOptOutHash(recipient: string, secret: string): string {
  const key = createHmac('sha256', secret).update(TARGET_LABEL).digest();
  return createHmac('sha256', key).update(normalisedRecipientAddress(recipient), 'utf8').digest('hex');
}

/**
 * The NG-42 keyless SHA-256 of the address. Kept only to READ opt-outs recorded
 * before NG-502 (their `AuditEvent.target` and the `h` of links already in mail
 * do not change). Nothing writes it any more.
 */
export function legacyEmailOptOutHash(recipient: string): string {
  return createHash('sha256').update(`${KEY_LABEL}:${normalisedRecipientAddress(recipient)}`, 'utf8').digest('hex');
}

function mac(body: string, secret: string): Buffer {
  const key = createHmac('sha256', secret).update(KEY_LABEL).digest();
  return createHmac('sha256', key).update(body).digest();
}

export function signOptOutToken(payload: OptOutPayload, secret: string): string {
  const wire: WireBody = {
    v: 1,
    k: payload.kind === 'decline' ? 'd' : 'u',
    h: payload.hash,
    s: payload.source,
    t: payload.tenantId,
    ...(payload.subject ? { b: payload.subject } : {}),
  };
  const body = Buffer.from(JSON.stringify(wire), 'utf8').toString('base64url');
  return `${body}.${mac(body, secret).toString('base64url')}`;
}

declare const verifiedOptOutBrand: unique symbol;

/**
 * NG-558: an {@link OptOutPayload} that came out of {@link verifyOptOutToken}. The brand exists
 * only at compile time: a plain object literal with the same fields does not type-check where this
 * type is required, so a caller cannot skip the signature check by building the payload itself.
 * `verifyOptOutToken` is the only place that produces it.
 */
export type VerifiedOptOutPayload = OptOutPayload & { readonly [verifiedOptOutBrand]: true };

/** Anything but an intact token of the right shape is `null`. */
export function verifyOptOutToken(raw: unknown, secret: string): VerifiedOptOutPayload | null {
  if (typeof raw !== 'string' || raw.length > MAX_TOKEN_LENGTH) return null;
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const body = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  // Shape first: Node's base64url decoder skips stray characters.
  if (!BASE64URL.test(body) || sig.length !== SIG_LENGTH || !BASE64URL.test(sig)) return null;
  const given = Buffer.from(sig, 'base64url');
  const expected = mac(body, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  let wire: Partial<WireBody>;
  try {
    wire = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<WireBody>;
  } catch {
    return null;
  }
  if (wire.v !== 1 || (wire.k !== 'u' && wire.k !== 'd')) return null;
  if (typeof wire.h !== 'string' || !HEX64.test(wire.h)) return null;
  if (typeof wire.t !== 'string' || wire.t === '') return null;
  if (typeof wire.s !== 'string' || !SOURCES.includes(wire.s)) return null;
  if (wire.b !== undefined && (typeof wire.b !== 'string' || !HEX64.test(wire.b))) return null;
  const payload: OptOutPayload = {
    kind: wire.k === 'd' ? 'decline' : 'unsubscribe',
    hash: wire.h,
    source: wire.s,
    tenantId: wire.t,
    ...(wire.b ? { subject: wire.b } : {}),
  };
  // The one place the brand is applied: the signature above has just been checked.
  return payload as VerifiedOptOutPayload;
}

function optOutUrl(baseUrl: string, payload: OptOutPayload, secret: string): string {
  return `${baseUrl}/api/email/opt-out?t=${encodeURIComponent(signOptOutToken(payload, secret))}`;
}

/**
 * NG-542: the result page's kind comes from the SIGNED token only. The `k` query parameter is
 * not signed, so it is ignored: editing it cannot change the copy. Old links keep working (they
 * carry the token too). `null` when the page is not a result page or the token does not verify.
 */
export function optOutDoneKind(query: Record<string, string | string[] | undefined>, secret: string | null): OptOutKind | null {
  if (!secret) return null;
  const token = typeof query.t === 'string' ? query.t : '';
  return optOutDoneKindOf(query, verifyOptOutToken(token, secret));
}

/**
 * NG-542 Ö-3: {@link optOutDoneKind} for a caller that already verified the token (the result page
 * verifies once and reuses it). Same rule: only `status=done` counts, and the kind is the token's.
 * NG-558: `verified` takes only the {@link VerifiedOptOutPayload} brand, so an unverified object
 * is rejected at compile time; `null` (no or invalid token) yields `null`.
 */
export function optOutDoneKindOf(
  query: Record<string, string | string[] | undefined>,
  verified: VerifiedOptOutPayload | null,
): OptOutKind | null {
  if (query.status !== 'done') return null;
  return verified?.kind ?? null;
}

/**
 * NG-502 Ö-1 (patron K-591715 = C, "all paths"): the recipient lifts their own
 * opt-out. The token names BOTH targets of the address (the HMAC and the legacy
 * SHA-256, so a record written under either is lifted) and the ContactBlock key.
 * `k: 'r'` keeps it apart from the opt-out tokens: each verifier rejects the other's kind.
 */
export interface ResubscribePayload {
  /** {@link emailOptOutHash} of the recipient. */
  hash: string;
  /** {@link legacyEmailOptOutHash} of the recipient: an NG-42 opt-out is lifted too. */
  legacyHash: string;
  /** The recipient's contact HMAC (ContactBlock.subjectHash). Required: a lift that cannot reach the block list is refused. */
  subject: string;
  /** NG-502 D-3: when the token was signed, epoch milliseconds (the app clock). */
  issuedAt: number;
}

interface ResubscribeWire {
  v: 1;
  k: 'r';
  h: string;
  l: string;
  b: string;
  /** `issuedAt`, epoch milliseconds. */
  i: number;
}

/** NG-502 D-3: a lift token is valid for 30 days after it was signed. */
export const RESUBSCRIBE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** A token signed on a host whose clock runs this far ahead is refused, not trusted. */
export const RESUBSCRIBE_CLOCK_SKEW_MS = 5 * 60 * 1000;

export function resubscribePayloadFor(recipient: string, subject: string, secret: string, issuedAt: number = Date.now()): ResubscribePayload {
  return { hash: emailOptOutHash(recipient, secret), legacyHash: legacyEmailOptOutHash(recipient), subject, issuedAt };
}

export function signResubscribeToken(payload: ResubscribePayload, secret: string): string {
  const wire: ResubscribeWire = { v: 1, k: 'r', h: payload.hash, l: payload.legacyHash, b: payload.subject, i: payload.issuedAt };
  const body = Buffer.from(JSON.stringify(wire), 'utf8').toString('base64url');
  return `${body}.${mac(body, secret).toString('base64url')}`;
}

/**
 * Anything but an intact `r` token of the right shape, or one older than
 * {@link RESUBSCRIBE_MAX_AGE_MS} (or signed in the future), is `null`. Whether a
 * newer lift or opt-out has made it stale is decided in the database, by liftOptOut.
 */
export function verifyResubscribeToken(raw: unknown, secret: string, now: number = Date.now()): ResubscribePayload | null {
  if (typeof raw !== 'string' || raw.length > MAX_TOKEN_LENGTH) return null;
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const body = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!BASE64URL.test(body) || sig.length !== SIG_LENGTH || !BASE64URL.test(sig)) return null;
  const given = Buffer.from(sig, 'base64url');
  const expected = mac(body, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  let wire: Partial<ResubscribeWire>;
  try {
    wire = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<ResubscribeWire>;
  } catch {
    return null;
  }
  if (wire.v !== 1 || wire.k !== 'r') return null;
  if (typeof wire.h !== 'string' || !HEX64.test(wire.h)) return null;
  if (typeof wire.l !== 'string' || !HEX64.test(wire.l)) return null;
  if (typeof wire.b !== 'string' || !HEX64.test(wire.b)) return null;
  if (!Number.isSafeInteger(wire.i) || (wire.i as number) <= 0) return null;
  const issuedAt = wire.i as number;
  if (issuedAt > now + RESUBSCRIBE_CLOCK_SKEW_MS) return null;
  if (now - issuedAt > RESUBSCRIBE_MAX_AGE_MS) return null;
  return { hash: wire.h, legacyHash: wire.l, subject: wire.b, issuedAt };
}

/**
 * Which copy a link shows (NG-54 Soru 2). The first-contact mail is not an invitation, so its
 * decline link says "Stop emails from this organisation" and its confirm and done pages match.
 * The invitation keeps the invitation copy. The source is read from the SIGNED token, never
 * from a URL parameter, so the copy cannot be switched by editing a link.
 */
export type OptOutCopyKey = 'decline' | 'stopOrg' | 'unsubscribe';

export function optOutCopyKey(kind: OptOutKind, source: OptOutSource): OptOutCopyKey {
  if (kind === 'unsubscribe') return 'unsubscribe';
  return source === 'first-message' ? 'stopOrg' : 'decline';
}

/**
 * `message` with the opt-out added: the header for the mail client's own
 * button, and a decline and an unsubscribe link in both bodies. Turkish first,
 * English below, like the invitation it goes on: the recipient has no locale
 * on record.
 */
export function withOptOut(
  message: MailMessage,
  options: {
    baseUrl: string;
    secret: string;
    source: OptOutSource;
    tenantId: string;
    /** NG-54: CONTACT_SUBJECT_HASH_KEY. When set, the unsubscribe link also blocks platform-wide. */
    subjectHashKey?: string | null;
  }
): MailMessage {
  const { baseUrl, secret, source, tenantId, subjectHashKey } = options;
  // NG-502 Ö-5: the suppression check looks the target up under emailOptOutSecret(). A mail hashed
  // under any other key would carry an opt-out nobody reads, so a mismatch stops the send.
  if (emailOptOutSecret() !== secret) {
    throw new Error('withOptOut: secret differs from emailOptOutSecret(); the target hash would not match the suppression check');
  }
  const hash = emailOptOutHash(message.to, secret);
  const subject = subjectHashKey ? contactSubjectHash(message.to, subjectHashKey) : undefined;
  const unsubscribe = optOutUrl(baseUrl, { kind: 'unsubscribe', hash, source, tenantId, ...(subject ? { subject } : {}) }, secret);
  const decline = optOutUrl(baseUrl, { kind: 'decline', hash, source, tenantId }, secret);
  const declineKey = optOutCopyKey('decline', source);
  const tr = trMessages.EmailOptOut.footer;
  const en = enMessages.EmailOptOut.footer;
  const trDecline = tr[declineKey];
  const enDecline = en[declineKey];

  const text = [
    `${trDecline} / ${enDecline}: ${decline}`,
    `${tr.unsubscribe} / ${en.unsubscribe}: ${unsubscribe}`,
  ].join('\n');
  const link = (href: string, label: string) => `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;

  return {
    ...message,
    listUnsubscribe: unsubscribe,
    text: `${message.text ? `${message.text}\n\n` : ''}${text}`,
    html: `${message.html}
<hr/>
<p style="font-size:12px;color:#666">${link(decline, trDecline)} · ${link(unsubscribe, tr.unsubscribe)}</p>
<p style="font-size:12px;color:#666">${link(decline, enDecline)} · ${link(unsubscribe, en.unsubscribe)}</p>
`,
  };
}
