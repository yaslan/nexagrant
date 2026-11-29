'use client';

import { useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { formatCallTime } from './zoned-time';

// The viewer's zone never changes during a page view, so there is nothing to subscribe to.
const noSubscribe = () => () => {};
const readViewerTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;

/**
 * A call deadline shown twice: in Brussels (where the call closes) and in the viewer's own zone.
 * On the server (and in the hydration pass) the viewer zone is null, so the first render matches
 * the server markup; the viewer line appears right after hydration.
 */
export function ZonedDateTime({ iso, locale }: { iso: string; locale: string }) {
  const t = useTranslations('callDetails');
  const viewerTz = useSyncExternalStore(noSubscribe, readViewerTz, () => null);

  const parts = formatCallTime(iso, locale, viewerTz);
  if (!parts) return null;

  return (
    <span className="block">
      <span>
        <span className="text-muted">{t('timeBrusselsLabel')}: </span>
        {parts.brussels}
      </span>
      {parts.local && (
        <span className="block text-muted">
          {t('timeLocalLabel')}: {parts.local}
        </span>
      )}
    </span>
  );
}
