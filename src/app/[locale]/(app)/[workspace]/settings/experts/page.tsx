import type { Metadata } from 'next';
import { getFormatter, getTranslations } from 'next-intl/server';

import { PRODUCT_NAME } from '@/lib/brand';
import { withTenant } from '@/lib/db';
import { listLiveAssignments, listTenantExperts } from '@/lib/expert-assignment/server/admin';
import { requireTenantPageRole } from '@/lib/page-role';
import { getWorkspaceRoute } from '@/lib/routes';

import { revokeExpertAssignmentAction, setEligibilityApprovalAction } from './actions';
import AssignExpertForm from './assign-form';

/**
 * NG-439: Settings → Experts (tr `/ayarlar/uzmanlar`). The tenant admin seats an EXPERT member on
 * a call or an opportunity, withdraws a seat, and switches the call eligibility approval. The door
 * is `manage_users`, the permission behind Settings → Members where the expert is invited.
 */

/** How many catalogue calls the identifier field suggests; any other identifier can still be typed. */
const CALL_SUGGESTIONS = 200;
const OPPORTUNITY_OPTIONS = 200;

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'settings.experts' });
  return { title: `${t('title')} — ${PRODUCT_NAME}` };
}

export default async function ExpertSettingsPage({
  params,
}: {
  params: Promise<{ locale: string; workspace: string }>;
}) {
  const { locale, workspace } = await params;
  const scope = await requireTenantPageRole(locale, 'manage_users');
  const t = await getTranslations({ locale, namespace: 'settings.experts' });
  const format = await getFormatter({ locale });

  const view = await withTenant(scope.tenantId, async (tx) => {
    const [experts, assignments, calls, opportunities, profile] = await Promise.all([
      listTenantExperts(tx, scope.tenantId),
      listLiveAssignments(tx, scope.tenantId),
      tx.call.findMany({
        select: { callIdentifier: true, title: true },
        orderBy: [{ openDate: { sort: 'desc', nulls: 'last' } }, { callIdentifier: 'asc' }],
        take: CALL_SUGGESTIONS,
      }),
      tx.opportunity.findMany({
        where: { tenantId: scope.tenantId, deletedAt: null },
        select: { id: true, title: true },
        orderBy: { updatedAt: 'desc' },
        take: OPPORTUNITY_OPTIONS,
      }),
      tx.tenantProfile.findUnique({
        where: { tenantId: scope.tenantId },
        select: { expertEligibilityApprovalEnabled: true },
      }),
    ]);
    return { experts, assignments, calls, opportunities, profile };
  });

  const expertLabel = (name: string | null, email: string) => (name ? `${name} (${email})` : email);
  const eligibilityOn = view.profile?.expertEligibilityApprovalEnabled === true;

  return (
    <div className="max-w-4xl mx-auto py-8 sm:px-6 space-y-8">
      <nav aria-label={t('breadcrumbLabel')} className="flex items-center gap-2 text-xs font-medium text-ink-2">
        <a href={getWorkspaceRoute('settingsMembers', locale, workspace)} className="hover:text-ink transition-colors">
          {t('breadcrumbMembers')}
        </a>
        <span aria-hidden="true">/</span>
        <span aria-current="page" className="text-ink font-semibold">
          {t('title')}
        </span>
      </nav>

      <header>
        <h1 className="text-3xl font-bold font-heading text-ink mb-2">{t('title')}</h1>
        <p className="text-ink-2 text-sm">{t('intro')}</p>
      </header>

      <section aria-labelledby="experts-assign-heading" className="bg-surface border border-border rounded-2xl p-6 shadow-2xs">
        <h2 id="experts-assign-heading" className="text-xl font-semibold mb-4 text-ink">
          {t('assign.title')}
        </h2>
        <AssignExpertForm
          experts={view.experts.map((e) => ({ value: e.userId, label: expertLabel(e.name, e.email) }))}
          calls={view.calls.map((c) => ({ value: c.callIdentifier, label: c.title }))}
          opportunities={view.opportunities.map((o) => ({ value: o.id, label: o.title }))}
        />
      </section>

      <section aria-labelledby="experts-list-heading" className="bg-surface border border-border rounded-2xl p-6 shadow-2xs">
        <h2 id="experts-list-heading" className="text-xl font-semibold mb-4 text-ink">
          {t('list.title')}
        </h2>
        {view.assignments.length === 0 ? (
          <p data-testid="expert-assignments-empty" className="text-sm text-ink-2">
            {t('list.empty')}
          </p>
        ) : (
          <ul className="divide-y divide-border" data-testid="expert-assignments-list">
            {view.assignments.map((a) => {
              const targetText = a.call
                ? `${a.call.callIdentifier} · ${a.call.title}`
                : (a.opportunity?.title ?? '');
              return (
                <li
                  key={a.id}
                  data-testid="expert-assignment-row"
                  className="py-3 flex flex-col sm:flex-row sm:items-center gap-3 justify-between"
                >
                  <div className="min-w-0 text-sm">
                    <p className="font-semibold text-ink break-words">
                      {expertLabel(a.expertName, a.expertEmail)}
                      {a.isActiveExpert ? null : (
                        <span data-testid="expert-assignment-inactive" className="ml-2 text-xs font-semibold text-bad">
                          {t('list.inactive')}
                        </span>
                      )}
                    </p>
                    <p className="text-ink-2 break-words">
                      <span className="text-xs font-semibold uppercase tracking-wide text-muted mr-2">
                        {t(a.call ? 'list.kindCall' : 'list.kindOpportunity')}
                      </span>
                      {targetText}
                    </p>
                    <p className="text-xs text-muted">
                      {t('list.assignedAt', { date: format.dateTime(a.assignedAt, { dateStyle: 'medium' }) })}
                      {a.eligibilityDecision ? ` · ${t(`list.decision.${a.eligibilityDecision === 'APPROVED' ? 'APPROVED' : 'REJECTED'}`)}` : ''}
                    </p>
                  </div>
                  <form action={revokeExpertAssignmentAction} className="shrink-0">
                    <input type="hidden" name="assignmentId" value={a.id} />
                    <button
                      type="submit"
                      aria-label={t('list.revokeLabel', { expert: expertLabel(a.expertName, a.expertEmail), target: targetText })}
                      className="px-4 py-2 min-h-[44px] rounded-xl text-sm font-semibold border border-bad/40 text-bad hover:bg-bad/10 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-bad"
                    >
                      {t('list.revoke')}
                    </button>
                  </form>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section aria-labelledby="experts-eligibility-heading" className="bg-surface border border-border rounded-2xl p-6 shadow-2xs">
        <h2 id="experts-eligibility-heading" className="text-xl font-semibold mb-2 text-ink">
          {t('eligibility.title')}
        </h2>
        <p className="text-sm text-ink-2 mb-4">{t('eligibility.intro')}</p>
        {view.profile ? (
          <form action={setEligibilityApprovalAction} className="flex flex-col sm:flex-row sm:items-center gap-3">
            <p data-testid="expert-eligibility-state" className="text-sm text-ink">
              {t('eligibility.current')}{' '}
              <strong>{t(eligibilityOn ? 'eligibility.on' : 'eligibility.off')}</strong>
            </p>
            <input type="hidden" name="enabled" value={eligibilityOn ? 'false' : 'true'} />
            <button
              type="submit"
              className="px-4 py-2 min-h-[44px] rounded-xl text-sm font-semibold border border-border text-ink hover:bg-surface-hover transition focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {t(eligibilityOn ? 'eligibility.turnOff' : 'eligibility.turnOn')}
            </button>
          </form>
        ) : (
          <p data-testid="expert-eligibility-no-profile" className="text-sm text-ink-2">
            {t.rich('eligibility.noProfile', {
              link: (chunks) => (
                <a href={getWorkspaceRoute('settingsProfile', locale, workspace)} className="text-accent-ink underline">
                  {chunks}
                </a>
              ),
            })}
          </p>
        )}
      </section>
    </div>
  );
}
