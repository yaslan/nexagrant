/**
 * NG-630 — the pure part of the Call Fit screen: what an answer from the M0 routes means for the
 * screen, and how the list changes when a row is opened. No React, no fetch, no i18n here: the
 * screen turns the keys into sentences from `messages/*.json` (`callFit`).
 *
 * The contract is docs/agent-results/NG-629-coe-gnd.md (§FE sözleşmesi). A code the contract does
 * not list is `generic`, never shown raw.
 */
import type { CallFitListItem, MissingInfo } from '@/modules/m0/server/call-fit';
import type { KnownCriterionCode, UnknownCriterionCode } from '@/lib/scoring/call-rule-score';

export interface CallFitAllowance {
  /** `null` = unlimited plan. Never shown as a number. */
  limit: number | null;
  used: number;
  /** `null` when unlimited. */
  remaining: number | null;
  /** UTC instant of the next month start (Istanbul 00:00). */
  renewsAt: string;
}

export type CallFitRow = CallFitListItem;

/** Every failure the screen can show, one key per distinct sentence. */
export type CallFitErrorKey =
  | 'session'
  | 'moduleOff'
  | 'comingSoon'
  | 'planUpgrade'
  | 'role'
  | 'featureNotInPlan'
  | 'moduleClosed'
  | 'rateLimited'
  | 'profileEmpty'
  | 'profileIncomplete'
  | 'callNotOpen'
  | 'planLimit'
  | 'overloaded'
  | 'network'
  | 'generic';

export interface CallFitFailure {
  key: CallFitErrorKey;
  /** Seconds, from the `Retry-After` header of a 429. */
  retryAfter?: number;
  /** Fields the profile still lacks (409 profile_incomplete). */
  missing?: string[];
  /** The allowance a 403 NG_PLAN_LIMIT_REACHED carries. */
  allowance?: CallFitAllowance;
}

interface ErrorBody {
  error?: unknown;
  code?: unknown;
  missing?: unknown;
  allowance?: unknown;
}

const MODULE_CODES: Record<string, CallFitErrorKey> = {
  COMING_SOON: 'comingSoon',
  MODULE_OFF: 'moduleOff',
  PLAN_UPGRADE_REQUIRED: 'planUpgrade',
  ROLE: 'role',
  NG_FEATURE_NOT_IN_PLAN: 'featureNotInPlan',
  NG_MODULE_CLOSED: 'moduleClosed',
  NG_ROLE_FORBIDDEN: 'role',
};

function isAllowance(value: unknown): value is CallFitAllowance {
  if (!value || typeof value !== 'object') return false;
  const a = value as Partial<CallFitAllowance>;
  return (
    (a.limit === null || typeof a.limit === 'number') &&
    typeof a.used === 'number' &&
    (a.remaining === null || typeof a.remaining === 'number') &&
    typeof a.renewsAt === 'string'
  );
}

/** A positive whole number of seconds, or null for anything else. */
export function retryAfterSeconds(header: string | null): number | null {
  if (header === null || !/^[1-9]\d{0,5}$/.test(header.trim())) return null;
  return Number(header.trim());
}

/**
 * The screen's meaning of one failed answer. `status` is the HTTP status; `body` is the parsed JSON
 * (or null when the body is not JSON); `retryAfter` is the raw `Retry-After` header.
 */
export function failureOf(status: number, body: unknown, retryAfter: string | null): CallFitFailure {
  const data: ErrorBody = body && typeof body === 'object' ? (body as ErrorBody) : {};
  const code = typeof data.code === 'string' ? data.code : '';
  const error = typeof data.error === 'string' ? data.error : '';

  if (status === 401) return { key: 'session' };
  if (status === 403) {
    if (code === 'NG_PLAN_LIMIT_REACHED' && isAllowance(data.allowance)) {
      return { key: 'planLimit', allowance: data.allowance };
    }
    return { key: MODULE_CODES[code] ?? 'generic' };
  }
  if (status === 429) {
    const seconds = retryAfterSeconds(retryAfter);
    return seconds === null ? { key: 'generic' } : { key: 'rateLimited', retryAfter: seconds };
  }
  if (status === 409) {
    if (error === 'profile_incomplete') {
      const missing = Array.isArray(data.missing) ? data.missing.filter((m): m is string => typeof m === 'string') : [];
      return { key: 'profileIncomplete', missing };
    }
    if (error === 'profile_empty') return { key: 'profileEmpty' };
  }
  if (status === 404 && error === 'call_not_open') return { key: 'callNotOpen' };
  // NG-667: the scoring queue is full. Nothing was used; the user can try again in a few seconds.
  if (status === 503 && error === 'overloaded') return { key: 'overloaded' };
  return { key: 'generic' };
}

/** Field names of an incomplete profile, as the sentence needs them. */
export const PROFILE_FIELDS = ['country', 'trlRange'] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];

/** Dictionary key of a `missingInfo` entry (`call.trl` → `callTrl`). The screen reads `callFit.missing.<key>`. */
export function missingKeyOf(info: MissingInfo): string {
  switch (info) {
    case 'call.eligibleCountries':
      return 'callEligibleCountries';
    case 'call.eligibleApplicantTypes':
      return 'callEligibleApplicantTypes';
    case 'call.trl':
      return 'callTrl';
    case 'profile.country':
      return 'profileCountry';
    case 'profile.orgType':
      return 'profileOrgType';
    case 'profile.trlRange':
      return 'profileTrlRange';
    case 'profile.keywords':
      return 'profileKeywords';
  }
}

/**
 * The criterion codes the screen has a sentence for. Typed over every code the scorer can emit, so a code added or
 * removed in src/lib/scoring fails the build here (NG-630 Ö-3). Only the types are imported from the scorer.
 */
export const REASON_CODES: Record<KnownCriterionCode | UnknownCriterionCode, true> = {
  ULKE_UYGUN: true,
  ULKE_UYGUN_DEGIL: true,
  KURUM_TURU_UYGUN: true,
  KURUM_TURU_UYGUN_DEGIL: true,
  TRL_UYUMLU: true,
  TRL_UYUMSUZ: true,
  KONU_ORTUSMUYOR: true,
  KONU_ORTUSUYOR: true,
  KONU_KISMEN: true,
  KONU_BASLIKTA: true,
  KONU_ACIKLAMADA: true,
  PROFIL_ULKE_YOK: true,
  KISIT_KAYDI_YOK: true,
  KAYIT_YOK: true,
  PROFIL_KURUM_YOK: true,
  PROFIL_TRL_YOK: true,
  TRL_BILINMIYOR: true,
  PROFIL_ANAHTAR_YOK: true,
};

/** The key under `callFit.reason` for one criterion code. Anything the screen has no sentence for reads as `unknown`. */
export function reasonKeyOf(code: string): string {
  return Object.hasOwn(REASON_CODES, code) ? code : 'unknown';
}

/** The score as shown, or null when there is none. Never 0 for "unknown" (NG-634). */
export function scoreLabelOf(score: number | null): number | null {
  return typeof score === 'number' && Number.isFinite(score) ? Math.round(score) : null;
}

/** The allowance line's numbers. `unlimited` means no number is printed at all. */
export function allowanceView(a: CallFitAllowance): { unlimited: true } | { unlimited: false; used: number; limit: number; remaining: number } {
  if (a.limit === null) return { unlimited: true };
  return { unlimited: false, used: a.used, limit: a.limit, remaining: Math.max(0, a.remaining ?? a.limit - a.used) };
}

/**
 * Which requirement stops this tenant from applying to an opened call, or null when none does. A blocked call
 * keeps its score on the server, so the screen must say "cannot apply" before any number (NG-630 A-2).
 */
export function blockedKeyOf(status: string | undefined): 'country' | 'applicantType' | null {
  if (status === 'country_not_eligible') return 'country';
  if (status === 'applicant_type_not_eligible') return 'applicantType';
  return null;
}

/** True when the month has no check left on a capped plan. Unlimited (`remaining: null`) is never exhausted. */
export function isExhausted(remaining: number | null): boolean {
  return remaining !== null && remaining <= 0;
}

/** Replaces one locked row with the opened row, keeping the list order and every other row as it was. */
export function withOpenedRow(rows: readonly CallFitRow[], opened: CallFitRow): CallFitRow[] {
  return rows.map((row) => (row.identifier === opened.identifier ? opened : row));
}

/** Appends a page without repeating a call already on the screen (a call can move between two page requests). */
export function appendPage(rows: readonly CallFitRow[], next: readonly CallFitRow[]): CallFitRow[] {
  const seen = new Set(rows.map((row) => row.identifier));
  return [...rows, ...next.filter((row) => !seen.has(row.identifier))];
}
