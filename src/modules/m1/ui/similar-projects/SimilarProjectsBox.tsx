'use client';

import { useEffect, useId, useState } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';

import type { SimilarProject } from '@/core/contracts/similar-projects';
import { formatMinorWhole } from '@/lib/money';

import { PartnerSearchBoundary } from '../partner-search/PartnerSearchBoundary';
import { durationMonths, orderedMembers, readSimilarProjects, type SimilarProjectsView } from './model';

type State =
  | { kind: 'loading' }
  | { kind: 'ready'; view: SimilarProjectsView }
  | { kind: 'upgrade' }
  | { kind: 'hidden' }
  | { kind: 'error' };

/**
 * NG-50 (BE-16) — "Similar funded projects" on the call detail page: funded
 * CORDIS projects close to this topic, each with its consortium and budget.
 *
 * Every figure on a card comes from the CORDIS record named on that card
 * (rule 7); the box links to it. The empty answers (`insufficient`,
 * `no_match`, `no_data`) are warnings, not errors.
 */
export function SimilarProjectsBox(props: { topicIdentifier: string; upgradeHref: string }) {
  return (
    <PartnerSearchBoundary fallback={null}>
      <Box {...props} />
    </PartnerSearchBoundary>
  );
}

function Box({ topicIdentifier, upgradeHref }: { topicIdentifier: string; upgradeHref: string }) {
  const t = useTranslations('SimilarProjects');
  const id = useId();
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(
          `/api/cordis/similar-projects?topic=${encodeURIComponent(topicIdentifier)}&limit=10`,
          { signal: controller.signal, headers: { accept: 'application/json' } },
        );
        const body: unknown = await res.json().catch(() => null);
        // NexaGrant plan gate (route-gate.ts): 403 { code: 'NG_FEATURE_NOT_IN_PLAN' } means "upgrade".
        const code = body && typeof body === 'object' && 'code' in body ? body.code : undefined;
        const view = res.ok ? readSimilarProjects(body) : null;
        if (view) setState({ kind: 'ready', view });
        else if (res.ok) setState({ kind: 'error' });
        else if (res.status === 403 && code === 'NG_FEATURE_NOT_IN_PLAN') setState({ kind: 'upgrade' });
        // Module off, role without access, a topic the API does not know (live SEDIA hit) or refuses: nothing to say.
        else if ([400, 401, 403, 404].includes(res.status)) setState({ kind: 'hidden' });
        else setState({ kind: 'error' });
      } catch {
        if (!controller.signal.aborted) setState({ kind: 'error' });
      }
    })();
    return () => controller.abort();
  }, [topicIdentifier]);

  if (state.kind === 'hidden') return null;

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="mt-8 rounded-xl border border-border bg-ground/50 p-4 sm:p-5"
      data-testid="similar-projects-box"
    >
      <h2 id={`${id}-title`} className="text-base font-bold text-ink sm:text-lg">
        {t('title')}
      </h2>
      <p className="mt-1 text-xs text-muted">{t('subtitle')}</p>

      <div aria-live="polite" className="mt-3">
        {state.kind === 'loading' && <p className="text-xs text-muted">{t('loading')}</p>}
        {state.kind === 'error' && <p className="text-xs text-rose-700">{t('error')}</p>}
        {state.kind === 'upgrade' && (
          <p className="text-xs text-ink-2" data-testid="similar-projects-upgrade">
            {t('locked')}{' '}
            <Link href={upgradeHref} className="font-bold text-accent underline focus-visible:outline-2 focus-visible:outline-accent">
              {t('upgradeCta')}
            </Link>
          </p>
        )}
        {state.kind === 'ready' && <Ready view={state.view} />}
      </div>
    </section>
  );
}

function Ready({ view }: { view: SimilarProjectsView }) {
  const t = useTranslations('SimilarProjects');
  const warning =
    view.status === 'no_data'
      ? t('noData')
      : view.status === 'no_match' || view.projects.length === 0
        ? t('noMatch')
        : view.status === 'insufficient'
          ? t('insufficient', { count: view.projects.length, minimum: view.minimum })
          : null;
  return (
    <div className="space-y-3">
      {warning && (
        <p
          role="status"
          className="rounded-lg border border-amber/30 bg-amber/10 px-3 py-2 text-xs text-ink"
          data-testid="similar-projects-warning"
          data-status={view.status}
        >
          {warning}
        </p>
      )}
      {view.projects.length > 0 && (
        <>
          <p className="text-sm text-ink" data-testid="similar-projects-count">
            {t('count', { count: view.projects.length })}
          </p>
          <ul className="space-y-3" data-testid="similar-projects-list">
            {view.projects.map((p) => (
              <ProjectCard key={p.projectId} project={p} />
            ))}
          </ul>
        </>
      )}
      <p className="text-[11px] text-muted" data-testid="similar-projects-attribution">
        {view.frameworks.length > 0
          ? t('attributionScoped', { frameworks: view.frameworks.join(', ') })
          : t('attribution')}
      </p>
    </div>
  );
}

function ProjectCard({ project: p }: { project: SimilarProject }) {
  const t = useTranslations('SimilarProjects');
  const locale = useLocale();
  const members = orderedMembers(p);
  const money = (cents: number | null) =>
    cents === null ? t('unknown') : formatMinorWhole(cents, p.budget.currency, locale);
  const coord = p.consortium.coordinator;
  const months = durationMonths(p.startDate, p.endDate);
  return (
    <li
      className="rounded-lg border border-border bg-surface p-3 sm:p-4"
      data-testid="similar-project"
      data-project-id={p.projectId}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <a
          href={p.cordisUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-sm font-semibold text-accent hover:underline focus-visible:outline-2 focus-visible:outline-accent"
        >
          {p.acronym ? `${p.acronym} — ` : ''}
          {p.title}
        </a>
        <span className="font-mono text-[11px] text-muted">
          {p.framework} · {p.startDate?.slice(0, 4) ?? '—'}–{p.endDate?.slice(0, 4) ?? '—'}
        </span>
      </div>

      <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 text-xs text-ink-2 sm:grid-cols-2">
        <div>
          <dt className="inline font-semibold text-ink">{t('totalCost')}</dt>{' '}
          <dd className="inline" data-testid="similar-project-total">{money(p.budget.totalCostCents)}</dd>
        </div>
        <div>
          <dt className="inline font-semibold text-ink">{t('ecContribution')}</dt>{' '}
          <dd className="inline" data-testid="similar-project-ec">{money(p.budget.ecMaxContributionCents)}</dd>
        </div>
        <div>
          <dt className="inline font-semibold text-ink">{t('consortium')}</dt>{' '}
          <dd className="inline" data-testid="similar-project-consortium">
            {t('consortiumSummary', { size: p.consortium.size, countries: p.consortium.countries.length })}
          </dd>
        </div>
        <div>
          <dt className="inline font-semibold text-ink">{t('coordinator')}</dt>{' '}
          <dd className="inline" data-testid="similar-project-coordinator">
            {coord ? `${coord.name}${coord.country ? ` (${coord.country})` : ''}` : t('unknown')}
          </dd>
        </div>
        <div>
          <dt className="inline font-semibold text-ink">{t('duration')}</dt>{' '}
          <dd className="inline" data-testid="similar-project-duration">
            {months === null ? t('unknown') : t('durationMonths', { count: months })}
          </dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="inline font-semibold text-ink">{t('outputs')}</dt>{' '}
          <dd className="inline" data-testid="similar-project-outputs">
            {p.outputs == null
              ? t('outputsPreparing')
              : p.outputs.length === 0
                ? t('unknown')
                : p.outputs.join('; ')}
          </dd>
        </div>
      </dl>

      {p.similarity.matchedBy.length > 0 && (
        <p className="mt-2 flex flex-wrap gap-1" aria-label={t('matchedByLabel')}>
          {p.similarity.matchedBy.map((s) => (
            <span key={s} className="rounded-full border border-border bg-ground px-2 py-0.5 text-[11px] text-ink-2">
              {t(`signal.${s}`)}
            </span>
          ))}
        </p>
      )}

      {members.length > 0 && (
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer font-semibold text-accent">
            {t('showMembers', { count: p.consortium.size })}
          </summary>
          <ul className="mt-2 space-y-1 text-ink-2" data-testid="similar-project-members">
            {members.map((m) => (
              <li key={m.organisationId}>
                {m.name}
                {m.country ? ` · ${m.country}` : ''} · {t(m.role === 'coordinator' ? 'roleCoordinator' : 'roleParticipant')}
                {m.ecContributionCents !== null ? ` · ${money(m.ecContributionCents)}` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}

      <p className="mt-2 text-[11px] text-muted" data-testid="similar-project-evidence">
        {t('evidence', { id: p.evidence.projectId })}
      </p>
    </li>
  );
}
