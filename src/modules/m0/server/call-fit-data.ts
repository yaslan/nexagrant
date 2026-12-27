/**
 * NG-628 Faz B — reads what the M0 rule score needs. Read only: nothing is written here.
 *
 * The tenant's own rows (Tenant, TenantProfile) go through `withTenant`. `Topic` and `Call` are shared
 * tables with no tenantId (CLAUDE.md, `Call`/`Topic` are the calls catalogue), so they are read as the
 * calls search does, filtered to open calls.
 */
import { prisma, withTenant } from '@/lib/db';
import type { RuleCallV2 } from '@/lib/scoring/call-rule-score-v2';
import type { TenantProfileInput } from '@/modules/m0/server/call-fit';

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

/** The `at` of each `Topic.deadlines` entry ([{stage, at, tz}]); anything else is ignored. */
export function deadlineAtsOf(deadlines: unknown): string[] {
  if (!Array.isArray(deadlines)) return [];
  return deadlines
    .map((d) => (typeof d === 'object' && d !== null ? (d as { at?: unknown }).at : undefined))
    .filter((at): at is string => typeof at === 'string');
}

/** Open calls (Topic.status OPEN, next deadline not passed) as scoring inputs, in identifier order. */
export async function loadOpenCalls(now: Date): Promise<RuleCallV2[]> {
  const topics = await prisma.topic.findMany({
    where: {
      status: 'OPEN',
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
  });
  return topics.map((t) => ({
    identifier: t.identifier,
    title: t.title,
    callTitle: t.call.title,
    keywords: t.keywords,
    description: t.description,
    eligibleCountries: eligibleCountriesOf(t.eligibility),
    eligibleApplicantTypes: t.call.eligibleApplicantTypes,
    trl: t.trl,
    deadlineAts: deadlineAtsOf(t.deadlines),
  }));
}
