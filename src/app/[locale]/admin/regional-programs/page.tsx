import React from 'react';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { errorMessage } from '@/lib/errors';
import { PlatformAdminRequiredError } from '@/lib/tenant';
import { TR_PROVINCES } from '@/lib/readiness/provinces';
import { listRegionalProgramsAction } from './actions';
import RegionalProgramsClient from './client';
import type { RegionalProgramView } from '@/lib/regional-programs/view';

export const dynamic = 'force-dynamic';

/**
 * NG-637 — platform-admin ekranı: 26 kalkınma ajansı, bağlı iller, destek sayfası bağlantısı ve yayın
 * durumu. Her okuma ve yazma bir server action üzerinden gider; sayfa iş kuralı ya da veritabanı sorgusu
 * taşımaz.
 */
export default async function AdminRegionalProgramsPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'adminRegionalPrograms' });

  let programs: RegionalProgramView[] = [];
  let loadError = false;
  try {
    programs = await listRegionalProgramsAction();
  } catch (e) {
    if (e instanceof PlatformAdminRequiredError) notFound();
    console.error(`[AdminRegionalProgramsPage] load failed: ${errorMessage(e)}`);
    loadError = true;
  }

  const mapped = new Set(programs.flatMap((p) => p.provinces));
  const unmapped = TR_PROVINCES.filter((p) => !mapped.has(p));
  // Yalnız takvim günü: sunucu ve tarayıcı aynı UTC gününü görür; gelecek gün sunucuda da reddedilir.
  const todayUtc = new Date().toISOString().slice(0, 10);

  return (
    <div className="max-w-6xl mx-auto space-y-6">
      <header>
        <h1 className="text-2xl font-bold text-ink">{t('title')}</h1>
        <p className="mt-1 max-w-3xl text-sm text-ink-2">{t('subtitle')}</p>
      </header>

      {loadError ? (
        <p role="alert" className="rounded-lg border border-bad bg-surface px-4 py-3 text-sm font-medium text-bad">
          {t('load_error')}
        </p>
      ) : (
        <RegionalProgramsClient
          programs={programs}
          provinces={TR_PROVINCES}
          unmapped={unmapped}
          todayUtc={todayUtc}
        />
      )}
    </div>
  );
}
