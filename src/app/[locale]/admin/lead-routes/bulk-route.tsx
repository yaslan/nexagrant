'use client';

import React, { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import type { BulkRoutePreview } from '@/core/contracts/regional-programs';
import { bulkRouteRegionalProgramAction } from '../regional-programs/actions';

/**
 * NG-637 — "Ajans bölgesine göre toplu eşle". Önce önizleme, sonra onay. Varsayılan yalnız aktif
 * yönlendirmesi olmayan (boş) illeri doldurur; zaten yönlendirilmiş iller ayrı bir açık seçimle değişir.
 * Sunucu eylemi kendi yetkisini denetler; bu bileşen yalnız akışı yönetir.
 */

export interface BulkProgramOption {
  id: string;
  label: string;
  provinces: string[];
}

export interface BulkTenantOption {
  id: string;
  name: string;
}

type Feedback = { kind: 'ok' | 'error'; text: string };

export default function BulkRouteForm({ programs, tenants }: { programs: BulkProgramOption[]; tenants: BulkTenantOption[] }) {
  const t = useTranslations('adminLeadRoutes');
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [programId, setProgramId] = useState('');
  const [tenantId, setTenantId] = useState('');
  const [overwrite, setOverwrite] = useState(false);
  const [preview, setPreview] = useState<BulkRoutePreview | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const tenantName = (id: string) => tenants.find((x) => x.id === id)?.name ?? t('bulk_unknown_tenant');
  const selected = programs.find((p) => p.id === programId);
  const ready = programId !== '' && tenantId !== '';

  // A change of agency, tenant or the overwrite choice makes the old preview stale: it is dropped, never reused.
  const change = (fn: () => void) => {
    fn();
    setPreview(null);
    setFeedback(null);
  };

  const run = (apply: boolean) => {
    startTransition(async () => {
      try {
        // NG-637 Ö-2: the apply sends the plan on screen; the server compares it with the plan it computes.
        const res = await bulkRouteRegionalProgramAction({
          programId,
          targetTenantId: tenantId,
          overwrite,
          apply,
          ...(apply && preview ? { expected: preview } : {}),
        });
        if (!res.ok) {
          setFeedback({ kind: 'error', text: t(res.error === 'invalid_input' ? 'bulk_error_invalid' : res.error === 'tenant_ineligible' ? 'bulk_error_tenant_ineligible' : res.error === 'tenant_not_found' ? 'bulk_error_tenant_not_found' : res.error === 'concurrent_change' ? 'bulk_error_concurrent_change' : 'bulk_error_program') });
          // NG-637 N-3: after a failure the shown preview is stale; it is dropped together with its approve button.
          setPreview(null);
          return;
        }
        if (apply) {
          setPreview(null);
          setFeedback({ kind: 'ok', text: t('bulk_result', { count: res.value.applied }) });
          router.refresh();
        } else {
          // A fresh preview replaces an older refusal: that message was about the plan that is gone.
          setFeedback(null);
          setPreview(res.value.preview);
        }
      } catch {
        setPreview(null);
        setFeedback({ kind: 'error', text: t('bulk_error_generic') });
      }
    });
  };

  const routedOther = preview ? preview.alreadyRouted.filter((r) => !r.same) : [];
  const routedSame = preview ? preview.alreadyRouted.filter((r) => r.same) : [];
  const willMove = overwrite ? routedOther.length : 0;
  const willWrite = preview ? preview.empty.length + willMove : 0;

  return (
    <section aria-labelledby="lead-routes-bulk" className="space-y-3 rounded-xl border border-border bg-surface p-4" data-testid="bulk-route">
      <div>
        <h2 id="lead-routes-bulk" className="text-lg font-bold text-ink">{t('bulk_title')}</h2>
        <p className="mt-1 max-w-3xl text-sm text-ink-2">{t('bulk_subtitle')}</p>
      </div>

      {programs.length === 0 || tenants.length === 0 ? (
        <p className="text-sm text-ink-2">{programs.length === 0 ? t('bulk_no_programs') : t('bulk_no_tenants')}</p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-sm text-ink-2">
            {t('bulk_agency')}
            <select
              value={programId}
              onChange={(e) => change(() => setProgramId(e.target.value))}
              disabled={pending}
              className="min-h-9 rounded-md border border-border bg-surface px-2 py-1.5 text-sm text-ink"
            >
              <option value="">{t('bulk_agency_placeholder')}</option>
              {programs.map((p) => (
                <option key={p.id} value={p.id}>{t('bulk_agency_option', { agency: p.label, count: p.provinces.length })}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm text-ink-2">
            {t('bulk_tenant')}
            <select
              value={tenantId}
              onChange={(e) => change(() => setTenantId(e.target.value))}
              disabled={pending}
              className="min-h-9 rounded-md border border-border bg-surface px-2 py-1.5 text-sm text-ink"
            >
              <option value="">{t('bulk_tenant_placeholder')}</option>
              {tenants.map((tn) => (
                <option key={tn.id} value={tn.id}>{tn.name}</option>
              ))}
            </select>
          </label>
          <label className="flex items-start gap-2 text-sm text-ink sm:col-span-2">
            <input
              type="checkbox"
              checked={overwrite}
              onChange={(e) => change(() => setOverwrite(e.target.checked))}
              disabled={pending}
              className="mt-1 h-4 w-4"
            />
            <span>
              {t('bulk_overwrite')}
              <span className="block text-xs text-ink-2">{t('bulk_overwrite_hint')}</span>
            </span>
          </label>
        </div>
      )}

      {programs.length > 0 && tenants.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => run(false)} disabled={pending || !ready} className="min-h-9 rounded-md border border-border px-3 py-1.5 text-sm font-semibold text-ink disabled:opacity-50">
            {pending && !preview ? t('bulk_previewing') : t('bulk_preview')}
          </button>
          {preview && (
            <button type="button" onClick={() => run(true)} disabled={pending || willWrite === 0} className="min-h-9 rounded-md bg-accent px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50">
              {pending ? t('bulk_applying') : t('bulk_apply', { count: willWrite })}
            </button>
          )}
        </div>
      )}

      {preview && selected && (
        <div className="space-y-2 rounded-lg border border-border bg-surface-hover p-3 text-sm text-ink" data-testid="bulk-preview" aria-live="polite">
          {preview.empty.length === 0 ? (
            <p>{t('bulk_preview_none_empty')}</p>
          ) : (
            <p>
              <strong>{t('bulk_preview_fill', { count: preview.empty.length })}</strong>{' '}
              <span className="text-ink-2">{preview.empty.join(', ')}</span>
            </p>
          )}
          {routedSame.length > 0 && (
            <p className="text-ink-2">{t('bulk_preview_same', { count: routedSame.length, names: routedSame.map((r) => r.province).join(', ') })}</p>
          )}
          {routedOther.length > 0 && (
            <p className={overwrite ? 'font-semibold text-bad' : 'text-ink-2'}>
              {overwrite
                ? t('bulk_preview_move', { count: routedOther.length })
                : t('bulk_preview_keep', { count: routedOther.length })}{' '}
              <span className="font-normal">
                {routedOther.map((r) => `${r.province} → ${tenantName(r.tenantId)}`).join(', ')}
              </span>
            </p>
          )}
          <p className="text-xs text-ink-2">{t('bulk_preview_total', { count: willWrite })}</p>
        </div>
      )}

      <p role="status" aria-live="polite" className={`text-sm ${feedback?.kind === 'error' ? 'font-medium text-bad' : 'text-ink-2'}`}>
        {feedback?.text}
      </p>
    </section>
  );
}
