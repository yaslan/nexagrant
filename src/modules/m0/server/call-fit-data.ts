/**
 * NG-628 Faz B — reads what the M0 rule score needs. Read only: nothing is written here.
 *
 * The tenant's own rows (Tenant, TenantProfile) go through `withTenant`. `Topic` and `Call` are shared
 * tables with no tenantId (CLAUDE.md, `Call`/`Topic` are the calls catalogue), so they are read as the
 * calls search does, filtered to open calls.
 */
import { Prisma } from '@prisma/client';
import { prisma, withTenant } from '@/lib/db';
import {
  CALL_FIT_TIMEZONE,
  type CallEligibility,
  type CallFitCall,
  type TenantProfileInput,
} from '@/modules/m0/server/call-fit';

export async function loadTenantProfile(tenantId: string): Promise<TenantProfileInput | null> {
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { country: true, orgType: true },
    });
    const profile = await tx.tenantProfile.findUnique({
      where: { tenantId },
      select: { keywords: true, trlRange: true },
    });
    if (!tenant || !profile) return null;
    return {
      country: tenant.country,
      orgType: tenant.orgType,
      keywords: profile.keywords,
      trlRange: profile.trlRange,
    };
  });
}

/** `Topic.eligibility.eligibleCountries` when it is a string list; null when not recorded. */
export function eligibleCountriesOf(eligibility: unknown): string[] | null {
  if (typeof eligibility !== 'object' || eligibility === null) return null;
  const list = (eligibility as { eligibleCountries?: unknown }).eligibleCountries;
  if (!Array.isArray(list)) return null;
  const countries = list.filter((c): c is string => typeof c === 'string' && c.length > 0);
  return countries.length > 0 ? countries : null;
}

/**
 * `Topic.eligibility` fields the country rule reads beyond `eligibleCountries`: the exclusion list and the
 * `restricted` label. Null when the row records neither (then the country stays unknown, never a block).
 */
export function eligibilityOf(eligibility: unknown): CallEligibility | null {
  if (typeof eligibility !== 'object' || eligibility === null) return null;
  const row = eligibility as { restricted?: unknown; countriesExcluded?: unknown };
  const countriesExcluded = Array.isArray(row.countriesExcluded)
    ? row.countriesExcluded.filter((c): c is string => typeof c === 'string' && c.length > 0)
    : [];
  const restricted = typeof row.restricted === 'string' && row.restricted.trim() !== '' ? row.restricted : null;
  if (countriesExcluded.length === 0 && restricted === null) return null;
  return { restricted, countriesExcluded };
}

/**
 * Each `Topic.deadlines` entry ([{stage, at, tz}]) as `{ at, tz }`, with the timezone of its own row.
 * An entry without a timezone (rows written before the tz field) gets the Brussels default; entries
 * without an `at` are ignored.
 */
export function deadlineAtsOf(deadlines: unknown): Array<{ at: string; tz: string }> {
  if (!Array.isArray(deadlines)) return [];
  const out: Array<{ at: string; tz: string }> = [];
  for (const d of deadlines) {
    if (typeof d !== 'object' || d === null) continue;
    const { at, tz } = d as { at?: unknown; tz?: unknown };
    if (typeof at !== 'string') continue;
    out.push({ at, tz: typeof tz === 'string' && tz.length > 0 ? tz : CALL_FIT_TIMEZONE });
  }
  return out;
}

/** One row of the open-calls read: a topic with the title and applicant types of its call. */
type OpenCallRow = {
  identifier: string;
  title: string;
  keywords: string[];
  description: string | null;
  eligibility: unknown;
  trl: number | null;
  deadlines: unknown;
  callTitle: string;
  eligibleApplicantTypes: string[];
  nextDeadlineAt: Date | null;
};

/**
 * Reads in flight, by key: `all` for the whole list, `id:<identifier>` for one call. The two keys can never
 * meet (NG-655 B-4: an empty identifier used to share the whole-list key). See `loadOpenCalls`.
 */
const inFlight = new Map<string, Promise<readonly OpenCallRow[]>>();

/**
 * Open calls (Topic.status OPEN, next deadline not passed at `now`) as scoring inputs, in identifier order.
 * With `identifier`, only that call (empty when it is not open): the check route scores one call.
 *
 * NG-655: one SQL statement reads the topics joined to their calls. The former Prisma read (`$transaction`
 * with REPEATABLE READ, topics then calls) held a pooled connection for two round trips and waited on the
 * `Call` lock; at 300 concurrent reads the pool (10 connections, 1 s wait) ran out and 52–55 requests
 * answered 500. One statement holds one snapshot, so a topic is seen only with its call (an inner join:
 * `Topic.callId` is required, so no topic lacks its call), and the list does not depend on the pool.
 * The `identifier` filter is a bound parameter (`Prisma.sql`), never concatenated text.
 *
 * NG-664 B-3: the shared read no longer depends on `now`. It returns every OPEN topic with its
 * `nextDeadlineAt`, and each caller keeps the rows that are still open at its own `now`. A read shared by two
 * requests with different `now` therefore gives each of them exactly the list its own `now` would give.
 * NG-664 B-5: the shared rows are never handed out; each caller maps them into fresh objects with copied arrays.
 */
export function loadOpenCalls(now: Date, identifier?: string): Promise<CallFitCall[]> {
  // NG-655: concurrent requests for the same list share one read that is still in flight. The calls are shared
  // catalogue rows, and one read is ~3 MB at 1064 calls: 300 page requests at once each pulled it through the
  // 10-connection pool and most waited past its 1 s connect timeout. The entry is removed when the read settles,
  // so nothing is cached: a request gets at most the result of a read that started within the same burst.
  const key = identifier === undefined ? 'all' : `id:${identifier}`;
  let pending = inFlight.get(key);
  if (!pending) {
    pending = readOpenRows(identifier).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending.then((rows) => rows.filter((t) => isOpenAt(t.nextDeadlineAt, now)).map(callFitCallOf));
}

/** The SQL condition `nextDeadlineAt IS NULL OR nextDeadlineAt > now`, applied in code per caller. */
function isOpenAt(nextDeadlineAt: Date | null, now: Date): boolean {
  return nextDeadlineAt === null || nextDeadlineAt.getTime() > now.getTime();
}

async function readOpenRows(identifier?: string): Promise<readonly OpenCallRow[]> {
  const identifierFilter = identifier === undefined ? Prisma.empty : Prisma.sql`AND t.identifier = ${identifier}`;
  const rows = await prisma.$queryRaw<OpenCallRow[]>(Prisma.sql`
    SELECT t.identifier, t.title, t.keywords, t.description, t.eligibility, t.trl, t.deadlines,
           t."nextDeadlineAt" AS "nextDeadlineAt",
           c.title AS "callTitle", c."eligibleApplicantTypes" AS "eligibleApplicantTypes"
      FROM "Topic" t
      JOIN "Call" c ON c.id = t."callId"
     WHERE t.status = 'OPEN'
       ${identifierFilter}
     ORDER BY t.identifier ASC`);
  return Object.freeze(rows);
}

/** A copy of a list column; a NULL or non-list value is an empty list, so one bad row cannot throw for the rest. */
function listCopy<T>(value: readonly T[] | null | undefined): T[] {
  return Array.isArray(value) ? [...value] : [];
}

function callFitCallOf(t: OpenCallRow): CallFitCall {
  const deadlines = deadlineAtsOf(t.deadlines);
  return {
    identifier: t.identifier,
    title: t.title,
    callTitle: t.callTitle,
    keywords: listCopy(t.keywords),
    description: t.description,
    eligibleCountries: eligibleCountriesOf(t.eligibility),
    eligibility: eligibilityOf(t.eligibility),
    eligibleApplicantTypes: listCopy(t.eligibleApplicantTypes),
    trl: t.trl,
    deadlineAts: deadlines.map((d) => d.at),
    deadlines,
  };
}
