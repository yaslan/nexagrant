import { withTenant } from '@/lib/db';
import type { TopicStatInput } from './topic-stat-breakdown';

/** Üst sınır: ekran tek seferde en fazla bu kadar oran kaydı okur. */
export const TOPIC_STAT_READ_LIMIT = 500;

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
 * Oranı olan `TopicStat` kayıtları. `TopicStat` paylaşılan referans verisidir (tenantId taşımaz,
 * schema'da "shared"); okuma yine kiracı bağlamında yapılır ki tek yol aynı kalsın.
 */
export async function loadTopicStatRows(tenantId: string): Promise<TopicStatInput[]> {
  return withTenant(tenantId, async (tx) =>
    tx.topicStat.findMany({
      where: { successRate: { not: null } },
      orderBy: [{ importedAt: 'desc' }, { id: 'asc' }],
      take: TOPIC_STAT_READ_LIMIT,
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
    }),
  );
}
