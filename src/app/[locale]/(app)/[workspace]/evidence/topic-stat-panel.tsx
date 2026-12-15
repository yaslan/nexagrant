'use client';

import { useMemo, useTransition } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { usePathname, useRouter } from 'next/navigation';

import {
  buildTopicStatBreakdown,
  type TopicStatGroup,
  type TopicStatInput,
} from '@/modules/m3/server/topic-stat-breakdown';
import {
  TOPIC_STAT_ORG_CODES,
  isOrgTypeFilter,
  type OrgTypeFilter,
  type TopicStatOrgCode,
} from '@/modules/m3/server/topic-stat-org';

interface Props {
  /** Seçili filtreye göre sunucuda okunmuş kayıtlar (filtre DB'de uygulanır). */
  rows: TopicStatInput[];
  /** Kiracının TopicStat kodu (`topicStatOrgTypeFor`); `null` ise öne çıkarma yok. */
  preferred: TopicStatOrgCode | null;
  /** Sunucunun çözdüğü aktif filtre (URL `?orgType=` yoksa kiracı tipi ya da `ALL`). */
  filter: OrgTypeFilter;
  /** Okuma sınırı aşıldı mı (en yeni `limit` kayıt gösteriliyor). */
  truncated: boolean;
  limit: number;
}

function groupKey(group: TopicStatGroup): string {
  return `${group.kind}:${group.orgType ?? group.rawCode ?? ''}`;
}

/**
 * NG-465 — konuya göre başarı oranları, kurum tipine göre filtrelenir ve gruplanır.
 * Varsayılan filtre kiracının kurum tipidir. Her satır bir TopicStat kaydına bağlıdır (kural 7).
 * Bu bir iç istatistiktir; resmî puan değildir.
 */
export default function TopicStatPanel({ rows, preferred, filter, truncated, limit }: Props) {
  const t = useTranslations('evidence.topicStat');
  const locale = useLocale();
  const router = useRouter();
  const pathname = usePathname();
  const [pending, startTransition] = useTransition();

  const breakdown = useMemo(
    () => buildTopicStatBreakdown(rows, filter, preferred),
    [rows, filter, preferred],
  );
  const pct = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });

  const onFilterChange = (value: string) => {
    if (!isOrgTypeFilter(value)) return;
    // Filtre sunucuda uygulanır: URL değişir, sayfa seçili tipin kayıtlarıyla yeniden okunur.
    startTransition(() => {
      router.replace(`${pathname}?orgType=${encodeURIComponent(value)}`, { scroll: false });
    });
  };

  return (
    <section aria-labelledby="topic-stat-heading" className="mt-10 border-t border-line pt-8">
      <h2 id="topic-stat-heading" className="text-xl font-bold font-heading text-ink">
        {t('title')}
      </h2>
      <p className="text-muted text-xs sm:text-sm mt-2 max-w-3xl leading-relaxed">{t('description')}</p>
      {preferred !== null && <p className="text-muted text-xs mt-2">{t('highlightNote')}</p>}

      <div className="mt-4 flex items-center gap-3">
        <label htmlFor="topic-stat-org-filter" className="text-sm font-medium text-ink">
          {t('filterLabel')}
        </label>
        <select
          id="topic-stat-org-filter"
          className="rounded border border-line bg-white px-2 py-1 text-sm"
          value={filter}
          disabled={pending}
          onChange={(e) => onFilterChange(e.target.value)}
        >
          <option value="ALL">{t('filterAll')}</option>
          {TOPIC_STAT_ORG_CODES.map((code) => (
            <option key={code} value={code}>
              {t(`org.${code}`)}
            </option>
          ))}
        </select>
      </div>

      {truncated && (
        <p role="status" className="mt-3 rounded border border-line bg-white px-3 py-2 text-xs text-muted">
          {t('truncated', { limit })}
        </p>
      )}

      {breakdown.groups.length === 0 ? (
        <p className="mt-6 text-sm text-muted">{t('empty')}</p>
      ) : (
        <div className="mt-6 space-y-6">
          {breakdown.groups.map((group) => (
            <div key={groupKey(group)}>
              <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
                {group.kind === 'known' && group.orgType
                  ? t(`org.${group.orgType}`)
                  : group.kind === 'unknown'
                    ? t('unknownGroup', { code: group.rawCode ?? '' })
                    : t('unspecified')}
                {group.highlighted && (
                  <span className="rounded bg-accent/10 px-2 py-0.5 text-xs font-medium text-accent">
                    {t('highlightBadge')}
                  </span>
                )}
              </h3>
              <ul className="mt-2 divide-y divide-line rounded border border-line bg-white">
                {group.lines.map((line) => (
                  <li key={line.topicStatId} className="px-3 py-2 text-sm">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="font-mono text-xs text-ink">{line.topicPrefix}</span>
                      <span className="font-semibold text-ink">
                        {t('rateLabel')}: {pct.format(line.successRate)}%
                      </span>
                    </div>
                    <div className="mt-1 text-xs text-muted">
                      {line.country ?? t('allCountries')}
                      {' · '}
                      {t('proposalsFunded', { funded: line.funded ?? '—', proposals: line.proposals ?? '—' })}
                      {' · '}
                      {t('sourceLabel', { source: line.source })}
                      {' · '}
                      {t('recordLabel', { id: line.topicStatId })}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
