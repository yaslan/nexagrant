import React from 'react';
import { getTranslations } from 'next-intl/server';
import { BarChart3 } from 'lucide-react';

/**
 * System success-measurement panel (spec §14, FE-1.6).
 *
 * Its numbers come from the BE-18 (NG-44) calculation functions, and BE-18 is not
 * built yet. Until it is, this page shows the metric names and the status
 * "BE-18 bekliyor", with no value. A mock or a fixed figure here would be a number
 * nobody measured, so every value cell reads "—" until a real Evidence/TopicStat-
 * backed source replaces this block.
 */
const METRIC_KEYS = ['applications', 'acceptanceRate', 'jointResponseRate'] as const;

export default async function AdminMetricsPage({
  params,
}: {
  params: Promise<{ locale?: string }>;
}) {
  const { locale = 'tr' } = await params;
  const t = await getTranslations({ locale, namespace: 'adminMetrics' });

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-surface p-4 sm:p-6 rounded-xl border shadow-2xs">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-ink">{t('title')}</h1>
          <p className="text-xs sm:text-sm text-muted">{t('subtitle')}</p>
        </div>
        <div className="flex items-center space-x-2 bg-surface-hover text-ink border border-border px-3 py-1.5 rounded-lg text-xs font-semibold shrink-0 self-start sm:self-auto">
          <BarChart3 className="w-4 h-4 text-ink-2" aria-hidden="true" />
          <span>{t('badge')}</span>
        </div>
      </div>

      <div role="status" className="bg-amber/10 border-l-4 border-amber p-4 rounded-xl text-xs text-ink-2">
        <p className="font-bold text-ink">{t('waitingTitle')}</p>
        <p className="mt-1">{t('waitingBody')}</p>
      </div>

      <div className="bg-surface border rounded-xl shadow-2xs overflow-x-auto">
        <table className="w-full text-left border-collapse text-sm min-w-[480px]">
          <caption className="sr-only">{t('tableCaption')}</caption>
          <thead>
            <tr className="bg-ground border-b text-ink-2 font-semibold">
              <th scope="col" className="p-4">{t('colMetric')}</th>
              <th scope="col" className="p-4 text-right">{t('colValue')}</th>
            </tr>
          </thead>
          <tbody>
            {METRIC_KEYS.map((key) => (
              <tr key={key} className="border-b last:border-0">
                <td className="p-4 text-ink">{t(`metrics.${key}`)}</td>
                <td className="p-4 text-right font-mono text-muted" aria-label={t('waitingValueLabel')}>
                  —
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
