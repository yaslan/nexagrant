import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { withTenant } from '@/lib/db';
import { isAssigned } from '@/lib/expert-assignment/server/access';
import { requireTenantPageRole } from '@/lib/page-role';

import { decideEligibilityAction } from './actions';

/**
 * NG-61 (Uzman): one call, shown only when it is assigned to the signed-in expert. An unassigned
 * call answers notFound, the same as a call that does not exist, so the page does not reveal that
 * it is there. The eligibility form appears only when the tenant has switched the setting on.
 */
export default async function ExpertCallPage({
  params,
}: {
  params: Promise<{ locale: string; workspace: string; id: string }>;
}) {
  const { locale, id } = await params;
  const scope = await requireTenantPageRole(locale, 'view_assigned');
  const t = await getTranslations('Expert.call');

  const view = await withTenant(scope.tenantId, async (tx) => {
    const assigned = await isAssigned(tx, scope.tenantId, scope.userId, { callId: id });
    if (!assigned) return null;
    const call = await tx.call.findUnique({ where: { id }, select: { id: true, title: true, callIdentifier: true } });
    if (!call) return null;
    const profile = await tx.tenantProfile.findUnique({
      where: { tenantId: scope.tenantId },
      select: { expertEligibilityApprovalEnabled: true },
    });
    const row = await tx.expertAssignment.findFirst({
      where: { tenantId: scope.tenantId, userId: scope.userId, callId: id, revokedAt: null },
      select: { eligibilityDecision: true },
    });
    return {
      call,
      eligibilityEnabled: profile?.expertEligibilityApprovalEnabled === true,
      decision: row?.eligibilityDecision ?? null,
    };
  }, { userId: scope.userId });

  if (!view) notFound();

  return (
    <main>
      <h1>
        {view.call.callIdentifier} · {view.call.title}
      </h1>
      <p>{t('internal')}</p>
      <section>
        <h2>{t('eligibilityTitle')}</h2>
        {view.eligibilityEnabled ? (
          <>
            <p>
              {t('current')}: {view.decision ? t(view.decision) : t('none')}
            </p>
            <form action={decideEligibilityAction}>
              <input type="hidden" name="callId" value={view.call.id} />
              <button type="submit" name="decision" value="APPROVED">
                {t('approve')}
              </button>
              <button type="submit" name="decision" value="REJECTED">
                {t('reject')}
              </button>
            </form>
          </>
        ) : (
          <p>{t('disabled')}</p>
        )}
      </section>
    </main>
  );
}
