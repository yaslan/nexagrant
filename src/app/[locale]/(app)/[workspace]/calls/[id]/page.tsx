import React from 'react';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { prisma, withTenant } from '@/lib/db';
import type { SediaTopic } from '@/lib/adapters/sedia';
import { resolveTopicByCode } from '@/lib/calls/resolve-topic';
import { CALL_STATUS_BADGE_CLASS, effectiveTopicStatus, type TopicStatusCode } from '@/lib/call-display';
import { pickNextDeadline } from '@/lib/call-deadline-stages';
import { formatMinorWhole } from '@/lib/money';
import { requireTenantPage } from '@/lib/tenant';
import { checkModuleAccess } from '@/lib/modules/access';
import { can } from '@/lib/rbac';
import { canonicalTopicRef } from '@/lib/calls/topic-ref';
import { findLiveCallOpportunityId } from '@/lib/k5-pipeline/call-opportunity';
import { normalizeWorkspaceSlug, resolveScopedWorkspace } from '@/lib/workspaces';
import { getWorkspaceRoute, publicCallDetailHref } from '@/lib/routes';
import { Tabs } from '@/components/ui/Tabs';
import {
  AiSummaryBox,
  CallDocumentsList,
  ChangeHistory,
  PrepWarning,
  type CallChangeEntry,
} from '@/components/calls/CallDetailSections';
import { ZonedDateTime } from '@/components/calls/ZonedDateTime';
import AddToPipelineButton from './add-button';
import { PartnerSignalBox } from '@/modules/m1/ui/partner-search/PartnerSignalBox';
import { SimilarProjectsBox } from '@/modules/m1/ui/similar-projects/SimilarProjectsBox';
import { createRelationship } from '../../relationships/actions';
import { presentCallChanges } from '@/lib/calls/call-changes';
import { listCallDocuments } from '@/lib/calls/call-documents';
import { getCallSummary, type CallSummarySource } from '@/lib/calls/call-summary';
import { computePrepWarning, prepWarningMessage } from '@/lib/calls/prep-warning';
import type { PromptLocale } from '@/lib/ai/prompts';
import type { CallAiSummaryView, CallDocumentView, CallPrepWarning } from '@/core/contracts/call-detail';

// The status badge's text: the callDetails namespace carries the same words as the list (callsPage).
const STATUS_LABEL_KEY = {
  OPEN: 'statusOpen',
  FORTHCOMING: 'statusForthcoming',
  CLOSED: 'statusClosed',
} as const satisfies Record<TopicStatusCode, string>;

export default async function CallDetailsPage({
  params,
}: {
  params: Promise<{ id: string; workspace: string; locale: string }>;
}) {
  const { id, workspace, locale } = await params;

  // The `[workspace]` segment is only a request (TASK-MUO12A7NHANOT, İNCELEME-76
  // Y-1). "Add to pipeline" below writes into it, so the page renders only under
  // a live workspace this membership covers: the `default` alias is replaced by
  // the real slug, and any other slug goes back through the workspace-free route,
  // which picks a permitted one (or /no-workspace). `createOpportunity` checks
  // again on write; this keeps the button from being offered for a workspace it
  // would refuse.
  //
  // The segment is normalised first (TASK-MUO64UQJUWEBI, İNCELEME-83 O-1): it may
  // arrive percent-encoded or upper-cased, and one that cannot be a slug at all is a
  // 404 here — sending it back through the workspace-free route is what looped.
  const scope = await requireTenantPage(locale);
  const requested = normalizeWorkspaceSlug(workspace);
  if (!requested) notFound();
  const scoped = await resolveScopedWorkspace(scope, requested);
  if (!scoped) redirect(publicCallDetailHref(locale, id));
  if (scoped.slug !== workspace) {
    redirect(getWorkspaceRoute('callDetail', locale, scoped.slug, encodeURIComponent(id)));
  }
  const t = await getTranslations('callDetails');

  let call: {
    id: string;
    title: string;
    /** null when the source does not name a programme: the screen says "unknown", never a default. */
    programme: string | null;
    /** The status a visitor sees (`effectiveTopicStatus`): a passed deadline reads CLOSED, as on the list. */
    status: TopicStatusCode;
    /** null when the source does not publish an action type: the screen says "unknown", never a default. */
    typeOfAction: string | null;
    /** null when the source does not publish a budget: the screen says "unknown", never a guess. */
    budgetPerProjectCents: number | null;
    /** ISO-4217 of `budgetPerProjectCents` (Call.currency for a stored topic; SEDIA is always EUR). */
    currency: string;
    /** null when the source does not publish a count. */
    numProjects: number | null;
    /** `tz` is the zone the record names for the deadline (null when it has none: shown in UTC). */
    deadlines: Array<{ stage: number; at: string; tz: string | null }>;
    /** null when the topic has no recorded description; the screen says so. */
    description: string | null;
    keywords: string[];
  } | null = null;
  // Only a stored topic has a change log; a live SEDIA hit has none recorded yet.
  let changeHistory: CallChangeEntry[] = [];
  // Only a stored topic has an archive and a tenant AI summary (both keyed on its row).
  let summarySource: CallSummarySource | null = null;
  // The preparation-time warning is decided by the server (BE-06), from the stored or the live deadlines.
  let prepWarning: CallPrepWarning | null = null;
  const now = new Date();

  try {
    const include = { call: { include: { programme: true } } } as const;
    let dbTopic = await prisma.topic.findFirst({
      where: { OR: [{ id }, { identifier: id }] },
      include,
    });
    // NG-454: a topic the nightly K1 run has not stored is looked up on SEDIA by **exact** code and
    // stored (idempotent upsert). This used to be a free-text search with pageSize 5, which returned
    // unrelated CREA-* topics for a code, so the page answered 404.
    let liveTopic: SediaTopic | null = null;
    if (!dbTopic) {
      const resolved = await resolveTopicByCode(id);
      if (resolved.kind === 'stored') {
        dbTopic = await prisma.topic.findFirst({ where: { identifier: resolved.identifier }, include });
      } else if (resolved.kind === 'live') {
        liveTopic = resolved.topic;
      }
    }

    if (dbTopic) {
      call = {
        id: dbTopic.identifier,
        title: dbTopic.title,
        programme: dbTopic.call?.programme?.name?.trim() || null,
        status: effectiveTopicStatus({ status: dbTopic.status, nextDeadlineAt: dbTopic.nextDeadlineAt }, now),
        typeOfAction: dbTopic.typeOfAction?.trim() || null,
        // The stored amount (TR agency topics are in TRY). A topic that publishes none shows "unknown".
        budgetPerProjectCents:
          dbTopic.budgetPerProjectCents !== null &&
          dbTopic.budgetPerProjectCents <= BigInt(Number.MAX_SAFE_INTEGER)
            ? Number(dbTopic.budgetPerProjectCents)
            : null,
        currency:
          dbTopic.budgetPerProjectCents !== null ? dbTopic.call?.currency?.trim() || 'EUR' : 'EUR',
        numProjects: dbTopic.numProjects,
        deadlines: (
          (dbTopic.deadlines as Array<{ stage: number; at: string; tz?: string | null }>) || []
        ).map((d) => ({ stage: d.stage, at: d.at, tz: d.tz ?? null })),
        description: dbTopic.description?.trim() ? dbTopic.description : null,
        keywords: dbTopic.keywords,
      };
      changeHistory = presentCallChanges(dbTopic.changeLog, {
        field: (f) => t(`historyField.${f}`),
        syncActor: (source) => t('historyActorSync', { source }),
        join: (labels) => labels.join(', '),
      });
      summarySource = {
        id: dbTopic.id,
        identifier: dbTopic.identifier,
        title: dbTopic.title,
        description: dbTopic.description,
        sourceUrl: dbTopic.sourceUrl,
      };
      prepWarning = computePrepWarning({
        deadlines: dbTopic.deadlines,
        nextDeadlineAt: dbTopic.nextDeadlineAt,
        now,
      });
    } else {
      // SEDIA has it but the store failed: shown from the live record.
      const matched = liveTopic;

      if (matched) {
        // A live record has no stored next deadline: the same rule as the stored row (NG-641), with
        // every round counted as possibly open (`multipleCutOff` true), so only a fully passed call reads CLOSED.
        const liveNextDeadlineAt = pickNextDeadline(matched.deadlines ?? [], true, now);
        call = {
          id: matched.identifier,
          title: matched.title,
          programme: matched.frameworkProgramme?.trim() || null,
          status: effectiveTopicStatus(
            {
              status: matched.status,
              nextDeadlineAt: liveNextDeadlineAt ? new Date(liveNextDeadlineAt) : null,
            },
            now,
          ),
          typeOfAction: matched.typeOfAction?.trim() || null,
          budgetPerProjectCents: matched.budgetPerProjectCents ?? null,
          currency: 'EUR',
          numProjects: matched.numProjects ?? null,
          deadlines: matched.deadlines?.map((d) => ({ stage: d.stage, at: d.at, tz: d.tz })) || [],
          description: matched.description?.trim() ? matched.description : null,
          keywords: matched.keywords ?? [],
        };
        prepWarning = computePrepWarning({ deadlines: matched.deadlines, nextDeadlineAt: null, now });
      }
    }
  } catch (e) {
    console.warn(`[CallDetailsPage] Topic resolution warning for ${id}:`, e);
  }

  if (!call) {
    notFound();
  }

  // Outside the try: a failed archive or summary read must fail the page, not show "no documents".
  let documents: CallDocumentView[] = [];
  let aiSummary: CallAiSummaryView | null = null;
  if (summarySource) {
    const topic = summarySource;
    const tenantId = scope.tenantId;
    const promptLocale: PromptLocale = locale === 'en' ? 'en' : 'tr';
    documents = await listCallDocuments(prisma, topic.id);
    aiSummary = await withTenant(tenantId, (tx) =>
      getCallSummary(tx, { tenantId, topic, documents, locale: promptLocale }),
    );
  }
  const tPrep = await getTranslations('callPrep');
  const prepMessage = prepWarningMessage(prepWarning, (key, values) => tPrep(key, values));

  // NG-658: the button area follows the M5 module state. Closed: a short note (and the Modules
  // path only for a role that may change modules; a plan refusal gets the plan text instead).
  // Open with a live opportunity for this call: a link to it, so a second one is not offered. Open
  // without one: the button. A role that may not view proposals sees none of this (no existence,
  // no link, and the lookup does not run for it: inceleme Ö-1).
  const opportunityModule = await checkModuleAccess('M5');
  const planRefused = opportunityModule.reason === 'PLAN_UPGRADE_REQUIRED';
  const tFit = await getTranslations('callFit');
  const canManageModules = can(scope.role as Parameters<typeof can>[0], 'manage_modules');
  const canViewOpportunity = can(scope.role as Parameters<typeof can>[0], 'view_proposal');
  const existingOpportunityId = opportunityModule.allowed && canViewOpportunity
    ? await withTenant(scope.tenantId, async (tx) => {
        const canonicalRef = await canonicalTopicRef(tx, call.id);
        if (!canonicalRef) return null;
        return findLiveCallOpportunityId(tx, { tenantId: scope.tenantId, workspaceId: scoped.id, canonicalRef });
      })
    : null;
  const pipelineRoute = getWorkspaceRoute('pipeline', locale, workspace);

  const tabs = [
    {
      id: 'summary',
      label: t('tabSummary'),
      content: (
        <div className="space-y-8">
          <div>
            <h3 className="text-xs font-semibold text-muted uppercase tracking-wider mb-3">
              {t('deadlinesTitle')}
            </h3>
            <ul className="space-y-3 text-xs sm:text-sm text-ink-2">
              {call.deadlines.map((d) => (
                <li key={d.stage}>
                  <strong className="text-ink">{t('stageLabel', { stage: d.stage })}</strong>{' '}
                  <ZonedDateTime iso={d.at} zone={d.tz} locale={locale} />
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h2 className="text-lg sm:text-xl font-bold text-ink mb-4 font-heading">
              {t('topicDescriptionTitle')}
            </h2>
            {call.description ? (
              <div className="prose max-w-none text-ink-2 text-xs sm:text-sm leading-relaxed whitespace-pre-wrap">
                {call.description}
              </div>
            ) : (
              <p className="text-sm text-muted">{t('descriptionEmpty')}</p>
            )}
          </div>
          <div>
            <h3 className="text-xs font-semibold text-muted uppercase tracking-wider mb-3">
              {t('keywordsTitle')}
            </h3>
            {call.keywords.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {call.keywords.map((kw) => (
                  <span key={kw} className="bg-ground border border-border text-ink-2 px-3 py-1 rounded-full text-xs font-medium">
                    {kw}
                  </span>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted">{t('keywordsEmpty')}</p>
            )}
          </div>
          <PartnerSignalBox
            topicIdentifier={call.id}
            upgradeHref={getWorkspaceRoute('settingsBilling', locale, workspace)}
            links={{
              partnerHref: getWorkspaceRoute('partnerDetail', locale, workspace, ':pic'),
              addToRelationships: createRelationship,
            }}
          />
          <SimilarProjectsBox
            topicIdentifier={call.id}
            upgradeHref={getWorkspaceRoute('settingsBilling', locale, workspace)}
          />
        </div>
      ),
    },
    {
      id: 'rules',
      label: t('tabRules'),
      content: (
        <ul className="space-y-2 text-xs sm:text-sm text-ink-2">
          <li>
            <strong className="text-ink">{t('budgetPerProject')}</strong>{' '}
            {call.budgetPerProjectCents === null
              ? t('unknownValue')
              : formatMinorWhole(call.budgetPerProjectCents, call.currency, locale)}
          </li>
          <li>
            <strong className="text-ink">{t('expectedProjects')}</strong>{' '}
            {call.numProjects ?? t('unknownValue')}
          </li>
        </ul>
      ),
    },
    {
      id: 'documents',
      label: t('tabDocuments'),
      content: <CallDocumentsList documents={documents} locale={locale} />,
    },
    {
      id: 'history',
      label: t('tabHistory'),
      content: <ChangeHistory entries={changeHistory} locale={locale} />,
    },
  ];

  return (
    <div className="max-w-4xl mx-auto py-4 sm:px-4 md:p-8">
      <div className="mb-6">
        <Link
          href={`/${locale}/${workspace}/cagrilar`}
          className="text-accent hover:underline text-xs sm:text-sm font-medium flex items-center gap-1"
        >
          ← {t('backToCalls')}
        </Link>
      </div>

      <div className="bg-surface p-6 md:p-8 rounded-xl shadow-xs border border-border">
        <div className="flex flex-col sm:flex-row justify-between items-start gap-4 mb-6">
          <div>
            <div className="flex flex-wrap items-center gap-2 mb-2">
              <span className="text-xs font-semibold bg-accent/15 text-accent-ink border border-accent/20 px-2.5 py-0.5 rounded-full uppercase tracking-wider">
                {call.programme ?? t('unknownValue')}
              </span>
              <span
                data-testid="call-status-badge"
                className={`text-xs font-semibold border px-2.5 py-0.5 rounded-full uppercase tracking-wider ${CALL_STATUS_BADGE_CLASS[call.status].detail}`}
              >
                {t(STATUS_LABEL_KEY[call.status])}
              </span>
              <span className="text-xs font-semibold bg-ground text-ink-2 border border-border px-2.5 py-0.5 rounded-full uppercase tracking-wider">
                {call.typeOfAction ?? t('unknownValue')}
              </span>
            </div>
            <h1 className="text-2xl md:text-3xl font-bold font-heading text-ink mb-2">{call.title}</h1>
            <p className="text-muted font-mono text-xs sm:text-sm">{call.id}</p>
          </div>

          {!opportunityModule.allowed ? (
            <div className="max-w-sm rounded-xl border border-border bg-ground px-4 py-3 text-sm text-ink-2">
              {planRefused ? (
                <p>{tFit('error.planUpgrade')}</p>
              ) : (
                <>
                  <p>{t('moduleOffNote')}</p>
                  {canManageModules ? (
                    <Link
                      href={getWorkspaceRoute('settingsModules', locale, workspace)}
                      className="mt-2 inline-block font-semibold text-accent-ink underline"
                    >
                      {t('moduleOffOpenSettings')}
                    </Link>
                  ) : (
                    <p className="mt-2">{t('moduleOffAskAdmin')}</p>
                  )}
                </>
              )}
            </div>
          ) : !canViewOpportunity ? null : existingOpportunityId ? (
            <div className="max-w-sm rounded-xl border border-border bg-ground px-4 py-3 text-sm text-ink-2">
              <p>{t('opportunityExists')}</p>
              <Link
                href={`${pipelineRoute}/${existingOpportunityId}`}
                className="mt-2 inline-block font-semibold text-accent-ink underline"
              >
                {t('opportunityExistsLink')}
              </Link>
            </div>
          ) : call.status === 'CLOSED' ? (
            <div
              data-testid="call-closed-note"
              className="max-w-sm rounded-xl border border-border bg-ground px-4 py-3 text-sm text-ink-2"
            >
              {t('closedNote')}
            </div>
          ) : (
            <AddToPipelineButton
              workspace={workspace}
              locale={locale}
              title={call.title}
              topicId={call.id}
              buttonLabel={t('addButton')}
              addingLabel={t('addingButton')}
              errorLabel={t('addError')}
            />
          )}
        </div>

        <PrepWarning message={prepMessage} />
        <AiSummaryBox summary={aiSummary} locale={locale} />

        <Tabs label={t('tabsLabel')} items={tabs} fit />
      </div>
    </div>
  );
}
