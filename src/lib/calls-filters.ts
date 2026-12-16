import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { isIsoAlpha2 } from '@/lib/iso-country';
import { TRL_MAX, TRL_MIN } from '@/lib/project-ideas/validate';
import { EU_EEA_CH_COUNTRIES } from '@/lib/scoring/g0-features';
import { callTrlRangeOf, trlFit, type TrlFitReason } from '@/lib/scoring/trl-fit';

/**
 * NG-46 — the applicant-type, country and TRL filters of the calls API, and the
 * TRL fit a row carries. Pure: query parameters in, a Prisma `where` fragment
 * out; no database, so every branch is unit-tested (tests/calls-filters.test.ts;
 * the country fragment also against Postgres in
 * tests/calls-country-filter.live.test.ts).
 *
 * Every parameter is optional. A request with none of them gets exactly the
 * query it got before this change (the route's published contract holds).
 *
 *   orgType            applicant-type code, e.g. SME, UNIVERSITY. Keeps topics
 *                      whose call lists it in `Call.eligibleApplicantTypes`,
 *                      and calls that list none: an empty list means no
 *                      restriction was recorded (the M18 matcher reads it the
 *                      same way, src/modules/m18/server/matching.ts).
 *   country            ISO 3166-1 alpha-2 (any case; "DE", "tr"). Keeps topics
 *                      whose `Topic.eligibility.eligibleCountries` is missing
 *                      or empty (no restriction recorded, the M8 reading:
 *                      src/modules/m8/server/minimum-partners.ts), or lists the
 *                      country. The list may hold the group tokens "EU", "EEA",
 *                      "CH" (inferEligibilityFromText in
 *                      src/lib/adapters/schemas/common.ts); a member country
 *                      matches its group, by the G0 gate's list
 *                      (src/lib/scoring/g0-features.ts). TR is associated, not a
 *                      member: an EU/EEA/CH-only call is not kept for TR.
 *   trlMin / trlMax   1..9, either or both. Keeps topics whose `Topic.trl` is
 *                      inside the range. A topic with an unknown TRL (NULL) is
 *                      left out, unless includeUnknownTrl=true.
 *   includeUnknownTrl  true | false (default false).
 *   ideaTrl            1..9, the applicant's / idea's TRL. Not a filter: each
 *                      row then carries `trlFit` (src/lib/scoring/trl-fit.ts)
 *                      against the topic's TRL. Unknown topic TRL → factor null,
 *                      reason "call_trl_unknown": neutral, never a zero.
 */

const TrlParam = z
  .string()
  .regex(/^\d{1,2}$/)
  .transform(Number)
  .pipe(z.number().int().min(TRL_MIN).max(TRL_MAX));

/** A code, not free text: letters first, then letters, digits, `_` or `-`. */
const OrgTypeParam = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{1,31}$/);

const BoolParam = z.enum(['true', 'false']).transform((v) => v === 'true');

/** Two letters, upper-cased, and an assigned ISO code: "EU", "UK", "XX" are refused. */
const CountryParam = z
  .string()
  .regex(/^[A-Za-z]{2}$/, 'expected an ISO 3166-1 alpha-2 country code')
  .transform((v) => v.toUpperCase())
  .refine(isIsoAlpha2, 'not an assigned ISO 3166-1 alpha-2 country code');

export const CallFilterSchema = z
  .object({
    orgType: OrgTypeParam.optional(),
    country: CountryParam.optional(),
    trlMin: TrlParam.optional(),
    trlMax: TrlParam.optional(),
    includeUnknownTrl: BoolParam.optional(),
    ideaTrl: TrlParam.optional(),
  })
  .refine((v) => v.trlMin === undefined || v.trlMax === undefined || v.trlMin <= v.trlMax, {
    message: 'trlMin must not exceed trlMax',
    path: ['trlMin'],
  });

export type CallFilters = z.infer<typeof CallFilterSchema>;

export const CALL_FILTER_KEYS = ['orgType', 'country', 'trlMin', 'trlMax', 'includeUnknownTrl', 'ideaTrl'] as const;

export type CallFilterParse =
  | { ok: true; filters: CallFilters }
  | { ok: false; field: string; message: string };

/**
 * Reads only the keys above; every other parameter is the route's own.
 * An empty value (`?orgType=`) is the same as leaving the key out.
 */
export function parseCallFilters(searchParams: URLSearchParams): CallFilterParse {
  const raw: Record<string, string> = {};
  for (const key of CALL_FILTER_KEYS) {
    const value = searchParams.get(key)?.trim();
    if (value) raw[key] = value;
  }
  const parsed = CallFilterSchema.safeParse(raw);
  if (parsed.success) return { ok: true, filters: parsed.data };
  const issue = parsed.error.issues[0];
  return {
    ok: false,
    field: String(issue?.path[0] ?? 'query'),
    message: issue?.message ?? 'invalid filter',
  };
}

/**
 * The `Topic` where-fragments for the filters, to be AND-ed with the route's
 * own conditions. Empty when no filter was given.
 */
export function topicFilterWhere(filters: CallFilters): Prisma.TopicWhereInput[] {
  const and: Prisma.TopicWhereInput[] = [];

  if (filters.trlMin !== undefined || filters.trlMax !== undefined) {
    const inRange: Prisma.TopicWhereInput = {
      trl: {
        ...(filters.trlMin !== undefined ? { gte: filters.trlMin } : {}),
        ...(filters.trlMax !== undefined ? { lte: filters.trlMax } : {}),
      },
    };
    and.push(filters.includeUnknownTrl ? { OR: [inRange, { trl: null }] } : inRange);
  }

  if (filters.orgType !== undefined) {
    // Codes are stored as written ("SME", "cooperative"); match the given
    // spelling, its upper and its lower case.
    const spellings = [...new Set([filters.orgType, filters.orgType.toUpperCase(), filters.orgType.toLowerCase()])];
    and.push({
      call: {
        OR: [
          { eligibleApplicantTypes: { hasSome: spellings } },
          { eligibleApplicantTypes: { isEmpty: true } },
        ],
      },
    });
  }

  if (filters.country !== undefined) {
    const path = ['eligibleCountries'];
    and.push({
      OR: [
        // Key missing (the seed's `{}`) or JSON null: no restriction recorded.
        { eligibility: { path, equals: Prisma.AnyNull } },
        { eligibility: { path, equals: [] } },
        ...countryEligibilityTokens(filters.country).map((token) => ({
          eligibility: { path, array_contains: [token] },
        })),
      ],
    });
  }

  return and;
}

/** EEA members outside the EU; with CH, the rest of the G0 list is the EU. */
const EEA_NOT_EU = new Set(['IS', 'LI', 'NO']);

/**
 * The `eligibleCountries` entries that admit `country`: the code itself, and
 * the group tokens it belongs to ("EU", "EEA"). CH is its own token.
 */
export function countryEligibilityTokens(country: string): string[] {
  const tokens = [country];
  if (!EU_EEA_CH_COUNTRIES.has(country) || country === 'CH') return tokens;
  if (!EEA_NOT_EU.has(country)) tokens.push('EU');
  tokens.push('EEA');
  return tokens;
}

/**
 * The country filter's meaning on one `Topic.eligibility` value, in memory: the
 * specification `topicFilterWhere` renders as SQL (and the live test holds the
 * two equal). Missing, null or empty list → kept; otherwise kept when a token
 * of `country` is listed. Entries are compared as stored (upper case codes).
 */
export function topicAdmitsCountry(eligibility: unknown, country: string): boolean {
  const list =
    typeof eligibility === 'object' && eligibility !== null
      ? (eligibility as { eligibleCountries?: unknown }).eligibleCountries
      : undefined;
  if (list === undefined || list === null) return true;
  if (!Array.isArray(list)) return false;
  if (list.length === 0) return true;
  return countryEligibilityTokens(country).some((token) => list.includes(token));
}

export interface RowTrlFit {
  /** 0..1 multiplier for a score; null = not applied (neutral). */
  factor: number | null;
  reason: TrlFitReason;
}

/** The `trlFit` of one row; null when the caller gave no `ideaTrl`. */
export function rowTrlFit(ideaTrl: number | undefined, topicTrl: number | null | undefined): RowTrlFit | null {
  if (ideaTrl === undefined) return null;
  const fit = trlFit(ideaTrl, callTrlRangeOf(topicTrl));
  return { factor: fit.trlFactor, reason: fit.reason };
}
