import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

import { assignedCallIds } from '@/lib/expert-assignment/server/access';
import { catalogPageNumber, expertCallCatalog } from '@/lib/expert-assignment/server/catalog';
import { withTenant } from '@/lib/db';
import { requireTenantPageRole } from '@/lib/page-role';

/**
 * NG-61 / NG-441 (Uzman): two lists. "Assigned to me" is the calls of the signed-in expert
 * (`assignedCallIds`, none unless the user is an EXPERT member right now). "Call catalogue" is every
 * call, assigned or not (K-590184): a Call is shared reference data, and only its catalogue columns
 * are read. Opportunities are not listed here: neither list opens them.
 */
export default async function ExpertAssignmentsPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; workspace: string }>;
  searchParams: Promise<{ sayfa?: string | string[] }>;
}) {
  const { locale, workspace } = await params;
  const scope = await requireTenantPageRole(locale, 'view_assigned');
  const { sayfa } = await searchParams;
  const page = catalogPageNumber(sayfa);
  const t = await getTranslations('Expert.assignments');
  const tc = await getTranslations('Expert.catalog');

  const { calls, catalog } = await withTenant(scope.tenantId, async (tx) => {
    const ids = await assignedCallIds(tx, scope.tenantId, scope.userId);
    const assigned =
      ids.length === 0
        ? []
        : await tx.call.findMany({
            where: { id: { in: ids } },
            select: { id: true, title: true, callIdentifier: true },
            orderBy: { callIdentifier: 'asc' },
          });
    return { calls: assigned, catalog: await expertCallCatalog(tx, page) };
  }, { userId: scope.userId });

  const base = `/${locale}/${workspace}/uzman`;

  const card = 'bg-surface border border-border rounded-2xl p-6 shadow-2xs';
  const link =
    'block py-3 min-h-[44px] text-sm text-ink hover:text-accent-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-lg';
  const pageLink =
    'inline-flex items-center px-4 min-h-[44px] rounded-xl text-sm font-semibold border border-border text-ink hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-accent';

  // A div, not <main>: the app shell already renders the page's one main landmark (NG-439).
  return (
    <div className="max-w-4xl mx-auto py-8 sm:px-6 space-y-6">
      <h1 className="text-3xl font-bold font-heading text-ink">{t('title')}</h1>
      <section aria-labelledby="expert-assigned" className={card}>
        <h2 id="expert-assigned" className="text-xl font-semibold text-ink mb-1">
          {t('assignedTitle')}
        </h2>
        <p className="text-sm text-ink-2 mb-3">{t('intro')}</p>
        {calls.length === 0 ? (
          <p data-testid="expert-assigned-calls-empty" className="text-sm text-ink-2">
            {t('empty')}
          </p>
        ) : (
          <ul data-testid="expert-assigned-calls" className="divide-y divide-border">
            {calls.map((call) => (
              <li key={call.id}>
                <Link href={`${base}/cagri/${call.id}`} className={link}>
                  {call.callIdentifier} · {call.title}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-labelledby="expert-catalog" className={card}>
        <h2 id="expert-catalog" className="text-xl font-semibold text-ink mb-1">
          {tc('title')}
        </h2>
        <p className="text-sm text-ink-2 mb-3">{tc('intro')}</p>
        {catalog.calls.length === 0 ? (
          <p className="text-sm text-ink-2">{tc('empty')}</p>
        ) : (
          <ul className="divide-y divide-border">
            {catalog.calls.map((call) => (
              <li key={call.id}>
                <Link href={`${base}/cagri/${call.id}`} className={link}>
                  {call.callIdentifier} · {call.title}
                </Link>
              </li>
            ))}
          </ul>
        )}
        <nav aria-label={tc('pages')} className="mt-4 flex flex-wrap gap-3">
          {catalog.page > 1 ? (
            <Link href={`${base}/atamalar?sayfa=${catalog.page - 1}`} prefetch={false} className={pageLink}>
              {tc('previous')}
            </Link>
          ) : null}
          {catalog.hasNext ? (
            <Link href={`${base}/atamalar?sayfa=${catalog.page + 1}`} prefetch={false} className={pageLink}>
              {tc('next')}
            </Link>
          ) : null}
        </nav>
      </section>
    </div>
  );
}
