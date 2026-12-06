import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { withTenant } from '@/lib/db';
import { expertCallView } from '@/lib/expert-assignment/server/catalog';
import { requireTenantPageRole } from '@/lib/page-role';

import { decideEligibilityAction } from './actions';

/**
 * NG-61 / NG-441 (Uzman): one call of the catalogue. Every expert reads the call itself (shared
 * reference data, K-590184); a call that does not exist answers notFound. The tenant's data on the
 * call (the eligibility setting, the expert's decision and its form) appears only on an assigned
 * call: `expertCallView` reads it after `isAssigned`, and `decideEligibilityAction` checks the
 * assignment again on write.
 */
export default async function ExpertCallPage({
  params,
}: {
  params: Promise<{ locale: string; workspace: string; id: string }>;
}) {
  const { locale, id } = await params;
  const scope = await requireTenantPageRole(locale, 'view_assigned');
  const t = await getTranslations('Expert.call');

  const view = await withTenant(
    scope.tenantId,
    (tx) => expertCallView(tx, { tenantId: scope.tenantId, userId: scope.userId, callId: id }),
    { userId: scope.userId }
  );

  if (!view) notFound();

  return (
    <main>
      <h1>
        {view.call.callIdentifier} · {view.call.title}
      </h1>
      <p>{t('internal')}</p>
      <section>
        <h2>{t('eligibilityTitle')}</h2>
        {!view.assigned ? (
          <p>{t('notAssigned')}</p>
        ) : view.eligibilityEnabled ? (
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
