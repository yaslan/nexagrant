/**
 * NG-465 — kurum tipi eşlemesi (M3 kanıt modülü, saf fonksiyon, IO yok).
 *
 * İki sözlük var ve birbirine eşit değil:
 *  - kiracı `Tenant.orgType` (kullanıcının kendi kurum tipi, `OrgType` enum'u);
 *  - `TopicStat.orgType` (Horizon Dashboard'dan gelen konu-bazlı kod: HES, REC, PRC, PUB, OTH).
 *
 * Bu dosya ikisini tek yerde köprüler. M1 (`partner-search/ingestor.ts` → `orgTypeFor`) kural 2
 * gereği import edilmez; aynı kod sözlüğü burada yeniden tanımlanır ve testle sabitlenir.
 *
 * Eşleme bir yargı kararıdır; lider tarafından onaylandı (NG-465, 2026-12-07). Değişirse
 * `topic-stat-org.test.ts` kırılır ve karar yeniden onaylanır.
 *  SME, LARGE, CONSULTANCY → PRC (özel sektör)      UNIVERSITY → HES (yükseköğretim)
 *  RESEARCH → REC (araştırma kuruluşu)              PUBLIC, MUNICIPALITY → PUB (kamu)
 *  NGO, CLUSTER → OTH (diğer)
 */

/** Horizon Dashboard `orgType` kodları (TopicStat.orgType, büyük harf). */
export const TOPIC_STAT_ORG_CODES = ['HES', 'REC', 'PRC', 'PUB', 'OTH'] as const;
export type TopicStatOrgCode = (typeof TOPIC_STAT_ORG_CODES)[number];

/** Kiracı kurum tipi (Prisma `OrgType` ile aynı değerler). */
export const TENANT_ORG_TYPES = [
  'SME',
  'LARGE',
  'UNIVERSITY',
  'RESEARCH',
  'PUBLIC',
  'NGO',
  'CONSULTANCY',
  'CLUSTER',
  'MUNICIPALITY',
] as const;
export type TenantOrgType = (typeof TENANT_ORG_TYPES)[number];

/**
 * Eşleme tablosu: onaylandı (NG-465, 2026-12-07).
 *
 * Kiracı `Tenant.orgType` şemada zorunlu ve `@default(SME)`dir; kurum tipini hiç seçmemiş bir
 * kiracı `SME` olur ve `PRC` grubu öne çıkar. Lider kararı (NG-465, 2026-12-07): varsayılan
 * kalır, şema değişmez. Öne çıkan grubun kiracı profilinden geldiği ve filtreden
 * değiştirilebileceği panelde satır olarak belirtilir.
 */
const TENANT_TO_TOPIC_STAT: Record<TenantOrgType, TopicStatOrgCode> = {
  SME: 'PRC',
  LARGE: 'PRC',
  CONSULTANCY: 'PRC',
  UNIVERSITY: 'HES',
  RESEARCH: 'REC',
  PUBLIC: 'PUB',
  MUNICIPALITY: 'PUB',
  NGO: 'OTH',
  CLUSTER: 'OTH',
};

function isTenantOrgType(value: string): value is TenantOrgType {
  return (TENANT_ORG_TYPES as readonly string[]).includes(value);
}

/**
 * Kiracının kurum tipini TopicStat koduna çevirir. Bilinmeyen, boş ya da `null` değer için `null`
 * döner: çağıran "öne çıkarma yok, tümünü göster" davranışına düşer; uydurma bir kod atanmaz.
 */
export function topicStatOrgTypeFor(tenantOrgType: string | null | undefined): TopicStatOrgCode | null {
  if (!tenantOrgType || !isTenantOrgType(tenantOrgType)) return null;
  return TENANT_TO_TOPIC_STAT[tenantOrgType];
}

/** Ekrandaki filtre: tüm kurum tipleri (`ALL`) veya bir TopicStat kodu. */
export type OrgTypeFilter = 'ALL' | TopicStatOrgCode;

export function isOrgTypeFilter(value: string): value is OrgTypeFilter {
  return value === 'ALL' || (TOPIC_STAT_ORG_CODES as readonly string[]).includes(value);
}
