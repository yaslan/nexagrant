/**
 * NG-628 Faz B — reads what the M0 rule score needs. Read only: nothing is written here.
 *
 * The tenant's own rows (Tenant, TenantProfile) go through `withTenant`. `Topic` and `Call` are shared
 * tables with no tenantId (CLAUDE.md, `Call`/`Topic` are the calls catalogue), so they are read as the
 * calls search does, filtered to open calls.
 */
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

/**
 * Open calls (Topic.status OPEN, next deadline not passed) as scoring inputs, in identifier order.
 * With `identifier`, only that call (empty when it is not open): the check route scores one call.
 */
export async function loadOpenCalls(now: Date, identifier?: string): Promise<CallFitCall[]> {
  // NG-648 D-2: Prisma reads the topics and then their calls in two statements. A call deleted between
  // them (the tests delete a topic, then its call, in parallel) left `t.call` empty, and the route answered
  // 500 with `TypeError`. Both reads share one REPEATABLE READ snapshot, so a topic is seen only with its call.
  const topics = await prisma.$transaction(
    (tx) =>
      tx.topic.findMany({
        where: {
          status: 'OPEN',
          ...(identifier === undefined ? {} : { identifier }),
          OR: [{ nextDeadlineAt: null }, { nextDeadlineAt: { gt: now } }],
        },
        orderBy: { identifier: 'asc' },
        select: {
          identifier: true,
          title: true,
          keywords: true,
          description: true,
          eligibility: true,
          trl: true,
          deadlines: true,
          call: { select: { title: true, eligibleApplicantTypes: true } },
        },
      }),
    { isolationLevel: 'RepeatableRead' },
  );
  return topics.map((t) => {
    const deadlines = deadlineAtsOf(t.deadlines);
    return {
      identifier: t.identifier,
      title: t.title,
      callTitle: t.call.title,
      keywords: t.keywords,
      description: t.description,
      eligibleCountries: eligibleCountriesOf(t.eligibility),
      eligibility: eligibilityOf(t.eligibility),
      eligibleApplicantTypes: t.call.eligibleApplicantTypes,
      trl: t.trl,
      deadlineAts: deadlines.map((d) => d.at),
      deadlines,
    };
  });
}
