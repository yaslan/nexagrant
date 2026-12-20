import EvidenceClient, { type EvidenceItemData } from './evidence-client';
import { errorMessage } from '@/lib/errors';
import { moduleGate } from '@/lib/modules/guard';
import { requireTenantPage } from '@/lib/tenant';
import { can } from '@/lib/rbac';
import type { Role } from '@prisma/client';
import { getTranslations } from 'next-intl/server';
import { loadEvidenceItems } from './data';
import TopicStatPanel from './topic-stat-panel';
import { topicStatOrgTypeFor, isOrgTypeFilter, type OrgTypeFilter } from '@/modules/m3/server/topic-stat-org';
import {
  TOPIC_STAT_READ_LIMIT,
  loadTenantOrgType,
  loadTopicStatRows,
} from '@/modules/m3/server/topic-stat-data';
import type { TopicStatInput } from '@/modules/m3/server/topic-stat-breakdown';

/**
 * The Evidence Pack (M3).
 *
 * The tenant used to come in as `session?.tenantId` and go into
 * `where: tenantId ? { tenantId } : {}` — a tenantless session read the whole
 * Evidence table across tenants (TASK-MTUGJTD5HZDW0). Resolution now goes
 * through `requireTenantPage`, which never returns without a tenant, and the
 * read itself lives in `./data.ts`, where `tenantId` is a required `string`
 * re-checked before Prisma is touched.
 */
export default async function EvidencePage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; workspace: string }>
  searchParams: Promise<{ orgType?: string | string[] }>
}) {
  const { locale } = await params;
  const { orgType: requestedOrgType } = await searchParams;
  const locked = await moduleGate('M3', locale);
  if (locked) return locked;

  // Redirects an anonymous visitor to login and a signed-in user with no
  // membership to /no-workspace. It cannot hand back a null or empty tenant.
  const { tenantId, role } = await requireTenantPage(locale);

  let evidence: EvidenceItemData[] = [];
  try {
    evidence = await loadEvidenceItems(tenantId, role);
  } catch (e) {
    // Kept so an offline or unseeded database renders an empty pack instead of
    // a crash. The failure mode is now "no rows", never "other tenants' rows".
    console.warn(`[Evidence] DB query bypassed: ${errorMessage(e)}`);
  }

  // NG-465: konu-bazlı oranlar. Okunamazsa panel boş kalır; kanıt listesi etkilenmez.
  // Filtre URL'den (?orgType=) gelir; yoksa kiracının kurum tipi (öne çıkan grup) varsayılandır.
  // Filtre veritabanı sorgusuna girer: sınır (500) yalnız seçili tipin kayıtlarına uygulanır.
  let topicStatRows: TopicStatInput[] = [];
  let topicStatTruncated = false;
  const tenantOrgType = await loadTenantOrgType(tenantId).catch((e: unknown) => {
    console.warn(`[Evidence] tenant org type bypassed: ${errorMessage(e)}`);
    return null;
  });
  const preferred = topicStatOrgTypeFor(tenantOrgType);
  const topicStatFilter: OrgTypeFilter =
    typeof requestedOrgType === 'string' && isOrgTypeFilter(requestedOrgType)
      ? requestedOrgType
      : (preferred ?? 'ALL');
  try {
    const read = await loadTopicStatRows(tenantId, topicStatFilter);
    topicStatRows = read.rows;
    topicStatTruncated = read.truncated;
  } catch (e) {
    console.warn(`[Evidence] topic stats bypassed: ${errorMessage(e)}`);
  }

  const t = await getTranslations('evidence');

  return (
    <div className="max-w-5xl mx-auto py-8 sm:px-4">
      <div className="mb-8">
        <h1 className="text-3xl font-bold font-heading text-ink">
          {t('pageTitle')}
        </h1>
        <p className="text-muted text-xs sm:text-sm mt-2 max-w-3xl leading-relaxed">
          {t('pageDescription')}
        </p>
      </div>

      <EvidenceClient initialData={evidence} locale={locale} canEdit={can(role as Role, 'edit_proposal')} />

      <TopicStatPanel
        rows={topicStatRows}
        preferred={preferred}
        filter={topicStatFilter}
        truncated={topicStatTruncated}
        limit={TOPIC_STAT_READ_LIMIT}
      />
    </div>
  );
}
