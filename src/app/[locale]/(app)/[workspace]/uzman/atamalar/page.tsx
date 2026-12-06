import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

import { assignedCallIds } from '@/lib/expert-assignment/server/access';
import { withTenant } from '@/lib/db';
import { requireTenantPageRole } from '@/lib/page-role';

/**
 * NG-61 (Uzman): the calls assigned to the signed-in expert, and nothing else. The role door is
 * `view_assigned`; the rows are `assignedCallIds`, which returns none unless the user is an EXPERT
 * member right now. Opportunities are not listed here: a call assignment does not open them.
 */
export default async function ExpertAssignmentsPage({
  params,
}: {
  params: Promise<{ locale: string; workspace: string }>;
}) {
  const { locale, workspace } = await params;
  const scope = await requireTenantPageRole(locale, 'view_assigned');
  const t = await getTranslations('Expert.assignments');

  const calls = await withTenant(scope.tenantId, async (tx) => {
    const ids = await assignedCallIds(tx, scope.tenantId, scope.userId);
    if (ids.length === 0) return [];
    return tx.call.findMany({
      where: { id: { in: ids } },
      select: { id: true, title: true, callIdentifier: true },
      orderBy: { callIdentifier: 'asc' },
    });
  }, { userId: scope.userId });

  return (
    <main>
      <h1>{t('title')}</h1>
      <p>{t('intro')}</p>
      {calls.length === 0 ? (
        <p>{t('empty')}</p>
      ) : (
        <ul>
          {calls.map((call) => (
            <li key={call.id}>
              <Link href={`/${locale}/${workspace}/uzman/cagri/${call.id}`}>
                {call.callIdentifier} · {call.title}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
