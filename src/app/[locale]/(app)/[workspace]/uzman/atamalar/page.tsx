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
  });

  // A div, not <main>: the app shell already renders the page's one main landmark (NG-439).
  return (
    <div className="max-w-4xl mx-auto py-8 sm:px-6">
      <h1 className="text-3xl font-bold font-heading text-ink mb-2">{t('title')}</h1>
      <p className="text-sm text-ink-2 mb-6">{t('intro')}</p>
      {calls.length === 0 ? (
        <p data-testid="expert-assigned-calls-empty" className="text-sm text-ink-2 bg-surface border border-border rounded-2xl p-6">
          {t('empty')}
        </p>
      ) : (
        <ul data-testid="expert-assigned-calls" className="bg-surface border border-border rounded-2xl divide-y divide-border">
          {calls.map((call) => (
            <li key={call.id}>
              <Link
                href={`/${locale}/${workspace}/uzman/cagri/${call.id}`}
                className="block px-6 py-4 min-h-[44px] text-sm text-ink hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-2xl"
              >
                <span className="font-mono text-xs text-muted mr-2">{call.callIdentifier}</span>
                <span className="font-semibold">{call.title}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
