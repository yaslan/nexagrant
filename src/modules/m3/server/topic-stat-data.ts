import { withTenant } from '@/lib/db';
import type { TopicStatInput } from './topic-stat-breakdown';
import type { OrgTypeFilter } from './topic-stat-org';

/**
 * Üst sınır: ekran tek seferde en fazla bu kadar oran kaydı okur. Sınır kurum tipi filtresinden
 * SONRA uygulanır (NG-465 B2): seçili tipin kayıtları, başka tiplerin kayıtları yüzünden düşmez.
 */
export const TOPIC_STAT_READ_LIMIT = 500;

export interface TopicStatRead {
  rows: TopicStatInput[];
  /** Filtreye uyan kayıt sınırı aştı; ekran "yalnız en yeni N kayıt" uyarısını gösterir. */
  truncated: boolean;
}

/**
 * Kiracının kurum tipi (`Tenant.orgType`). Kiracı kaydı bulunamazsa `null`: çağıran öne çıkarma
 * yapmaz. Tenant kapsamı `withTenant` ile geçer (kural 1).
 */
export async function loadTenantOrgType(tenantId: string): Promise<string | null> {
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { orgType: true } });
    return tenant?.orgType ?? null;
  });
}

/**
 * Oranı olan `TopicStat` kayıtları, kurum tipi filtresi veritabanında uygulanarak.
 * `TopicStat` paylaşılan referans verisidir (tenantId taşımaz, schema'da "shared"); okuma yine
 * kiracı bağlamında yapılır ki tek yol aynı kalsın.
 *
 * `take` bir fazlasını ister: sınır aşılıp aşılmadığı böylece bilinir, sonuç yine `LIMIT` ile kesilir.
 */
export async function loadTopicStatRows(tenantId: string, filter: OrgTypeFilter): Promise<TopicStatRead> {
  return withTenant(tenantId, async (tx) => {
    const found = await tx.topicStat.findMany({
      where: {
        successRate: { not: null },
        ...(filter === 'ALL' ? {} : { orgType: { in: [filter] } }),
      },
      orderBy: [{ importedAt: 'desc' }, { id: 'asc' }],
      take: TOPIC_STAT_READ_LIMIT + 1,
      select: {
        id: true,
        topicId: true,
        topicPrefix: true,
        country: true,
        orgType: true,
        proposals: true,
        funded: true,
        successRate: true,
        source: true,
      },
    });
    return {
      rows: found.slice(0, TOPIC_STAT_READ_LIMIT),
      truncated: found.length > TOPIC_STAT_READ_LIMIT,
    };
  });
}
