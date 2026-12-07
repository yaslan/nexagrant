/**
 * NG-465 — kanıt ekranındaki konu-bazlı başarı oranı dökümü (saf fonksiyon, IO yok).
 *
 * Kural 7: gösterilen her oran bir `TopicStat` kaydına bağlıdır. Satır, kaydın kimliğini (`id`),
 * konu öneki, ülke ve kaynağını taşır; kod içinde sabit bir oran yoktur. Oranı olmayan kayıt
 * gösterilmez (uydurma 0 yazılmaz).
 */
import { TOPIC_STAT_ORG_CODES, type OrgTypeFilter, type TopicStatOrgCode } from './topic-stat-org';

export interface TopicStatInput {
  id: string;
  topicId: string | null;
  topicPrefix: string;
  country: string | null;
  orgType: string | null;
  proposals: number | null;
  funded: number | null;
  successRate: number | null;
  source: string;
}

export interface TopicStatLine {
  /** Oranın dayandığı `TopicStat.id` (kural 7). */
  topicStatId: string;
  topicPrefix: string;
  /** `null` = tüm ülkeler (TopicStat.country). */
  country: string | null;
  orgType: string | null;
  proposals: number | null;
  funded: number | null;
  successRate: number;
  source: string;
}

export interface TopicStatGroup {
  /** TopicStat kodu, ya da kurum tipi bilinmiyorsa `null`. */
  orgType: TopicStatOrgCode | null;
  /** Bu grup kiracının kurum tipine karşılık geliyor mu (öne çıkarılacak mı). */
  highlighted: boolean;
  lines: TopicStatLine[];
}

export interface TopicStatBreakdown {
  filter: OrgTypeFilter;
  groups: TopicStatGroup[];
  /** Filtre sonrası oranı olan toplam kayıt sayısı. */
  total: number;
}

function usableRate(value: number | null): value is number {
  return value !== null && Number.isFinite(value);
}

/**
 * `rows`'u filtreler, kurum tipine göre gruplar ve her grubu oran büyüklüğüne göre sıralar.
 * `preferred` (kiracının TopicStat kodu) varsa o grup en başa alınır ve `highlighted` olur.
 */
export function buildTopicStatBreakdown(
  rows: readonly TopicStatInput[],
  filter: OrgTypeFilter,
  preferred: TopicStatOrgCode | null,
): TopicStatBreakdown {
  const picked = rows.filter((row) => {
    if (!usableRate(row.successRate)) return false;
    if (filter === 'ALL') return true;
    return row.orgType?.toUpperCase() === filter;
  });

  const byOrg = new Map<string, TopicStatLine[]>();
  for (const row of picked) {
    const key = row.orgType ? row.orgType.toUpperCase() : 'UNSPECIFIED';
    const line: TopicStatLine = {
      topicStatId: row.id,
      topicPrefix: row.topicPrefix,
      country: row.country,
      orgType: row.orgType,
      proposals: row.proposals,
      funded: row.funded,
      successRate: row.successRate as number,
      source: row.source,
    };
    const bucket = byOrg.get(key);
    if (bucket) bucket.push(line);
    else byOrg.set(key, [line]);
  }

  // Sıra: tercih edilen kod → sabit TopicStat sırası → bilinmeyen kodlar (alfabetik) → belirtilmemiş.
  const order = [...TOPIC_STAT_ORG_CODES] as string[];
  const keys = [...byOrg.keys()].sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    const pa = preferred !== null && a === preferred ? -1 : ia === -1 ? (a === 'UNSPECIFIED' ? 2 : 1) : ia;
    const pb = preferred !== null && b === preferred ? -1 : ib === -1 ? (b === 'UNSPECIFIED' ? 2 : 1) : ib;
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });

  const groups: TopicStatGroup[] = keys.map((key) => {
    const lines = (byOrg.get(key) ?? []).sort((x, y) => y.successRate - x.successRate);
    const isKnown = (TOPIC_STAT_ORG_CODES as readonly string[]).includes(key);
    return {
      orgType: isKnown ? (key as TopicStatOrgCode) : null,
      highlighted: preferred !== null && key === preferred,
      lines,
    };
  });

  return { filter, groups, total: picked.length };
}
