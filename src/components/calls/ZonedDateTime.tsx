'use client';

import { useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { CALL_TIME_ZONE, formatCallTime } from './zoned-time';

// The viewer's zone never changes during a page view, so there is nothing to subscribe to.
const noSubscribe = () => () => {};
const readViewerTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;

/**
 * An instant shown in the zone its record names (`zone`: the deadline's own `deadlineTz`; null when
 * the record has none, which shows UTC), and in the viewer's own zone when that differs.
 * On the server (and in the hydration pass) the viewer zone is null, so the first render matches
 * the server markup; the viewer line appears right after hydration.
 */
export function ZonedDateTime({
  iso,
  locale,
  zone,
}: {
  iso: string;
  locale: string;
  zone: string | null;
}) {
  const t = useTranslations('callDetails');
  const viewerTz = useSyncExternalStore(noSubscribe, readViewerTz, () => null);

  const parts = formatCallTime(iso, locale, zone, viewerTz);
  if (!parts) return null;

  // The label names the zone the time is in: never "Brüksel saati" for an Istanbul record.
  const zoneLabel =
    parts.zone === CALL_TIME_ZONE
      ? t('timeBrusselsLabel')
      : parts.zone === 'Europe/Istanbul'
        ? t('timeIstanbulLabel')
        : t('timeZoneLabel', { zone: parts.zone });

  return (
    <span className="block">
      <span>
        <span className="text-muted">{zoneLabel}: </span>
        {parts.source}
      </span>
      {parts.local && (
        <span className="block text-muted">
          {t('timeLocalLabel')}: {parts.local}
        </span>
      )}
    </span>
  );
}
