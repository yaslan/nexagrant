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

/**
 * - `known`: bilinen Horizon kodu (`orgType` dolu, `TOPIC_STAT_ORG_CODES` içinde).
 * - `unknown`: kayıtta kod var ama bilinen değil (ör. `ACME`); ham kod `rawCode` ile taşınır.
 * - `unspecified`: kayıtta `orgType` hiç yok.
 */
export type TopicStatGroupKind = 'known' | 'unknown' | 'unspecified';

export interface TopicStatGroup {
  kind: TopicStatGroupKind;
  /** Yalnız `kind === 'known'` için dolu. */
  orgType: TopicStatOrgCode | null;
  /** Yalnız `kind === 'unknown'` için dolu: kayıtta yazan ham kod (büyük harf). */
  rawCode: string | null;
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

function isKnownCode(code: string): code is TopicStatOrgCode {
  return (TOPIC_STAT_ORG_CODES as readonly string[]).includes(code);
}

function toLine(row: TopicStatInput): TopicStatLine {
  return {
    topicStatId: row.id,
    topicPrefix: row.topicPrefix,
    country: row.country,
    orgType: row.orgType,
    proposals: row.proposals,
    funded: row.funded,
    successRate: row.successRate as number,
    source: row.source,
  };
}

/**
 * `rows`'u filtreler, kurum tipine göre gruplar ve her grubu oran büyüklüğüne göre sıralar.
 * `preferred` (kiracının TopicStat kodu) varsa o grup en başa alınır ve `highlighted` olur.
 *
 * Sıra: tercih edilen kod → sabit TopicStat sırası → tanınmayan kodlar (alfabetik) → belirtilmemiş.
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

  const known = new Map<TopicStatOrgCode, TopicStatLine[]>();
  const unknown = new Map<string, TopicStatLine[]>();
  const unspecified: TopicStatLine[] = [];

  for (const row of picked) {
    const line = toLine(row);
    if (!row.orgType) {
      unspecified.push(line);
      continue;
    }
    const code = row.orgType.toUpperCase();
    if (isKnownCode(code)) {
      const bucket = known.get(code);
      if (bucket) bucket.push(line);
      else known.set(code, [line]);
    } else {
      const bucket = unknown.get(code);
      if (bucket) bucket.push(line);
      else unknown.set(code, [line]);
    }
  }

  const buckets: TopicStatGroup[] = [
    ...[...known.entries()].map(([code, lines]) => ({
      kind: 'known' as const,
      orgType: code,
      rawCode: null,
      highlighted: false,
      lines,
    })),
    ...[...unknown.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([code, lines]) => ({
        kind: 'unknown' as const,
        orgType: null,
        rawCode: code,
        highlighted: false,
        lines,
      })),
    ...(unspecified.length > 0
      ? [{ kind: 'unspecified' as const, orgType: null, rawCode: null, highlighted: false, lines: unspecified }]
      : []),
  ];

  const rank = (group: TopicStatGroup): number => {
    if (preferred !== null && group.orgType === preferred) return -1;
    if (group.kind === 'known') return TOPIC_STAT_ORG_CODES.indexOf(group.orgType as TopicStatOrgCode);
    if (group.kind === 'unknown') return TOPIC_STAT_ORG_CODES.length;
    return TOPIC_STAT_ORG_CODES.length + 1;
  };

  const groups: TopicStatGroup[] = buckets
    .map((group) => ({
      ...group,
      highlighted: preferred !== null && group.orgType === preferred,
      lines: [...group.lines].sort((x, y) => y.successRate - x.successRate),
    }))
    .sort((a, b) => rank(a) - rank(b));

  return { filter, groups, total: picked.length };
}
