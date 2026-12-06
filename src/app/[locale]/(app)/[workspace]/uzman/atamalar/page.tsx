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

  return (
    <main>
      <h1>{t('title')}</h1>
      <section aria-labelledby="expert-assigned">
        <h2 id="expert-assigned">{t('assignedTitle')}</h2>
        <p>{t('intro')}</p>
        {calls.length === 0 ? (
          <p>{t('empty')}</p>
        ) : (
          <ul>
            {calls.map((call) => (
              <li key={call.id}>
                <Link href={`${base}/cagri/${call.id}`}>
                  {call.callIdentifier} · {call.title}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-labelledby="expert-catalog">
        <h2 id="expert-catalog">{tc('title')}</h2>
        <p>{tc('intro')}</p>
        {catalog.calls.length === 0 ? (
          <p>{tc('empty')}</p>
        ) : (
          <ul>
            {catalog.calls.map((call) => (
              <li key={call.id}>
                <Link href={`${base}/cagri/${call.id}`}>
                  {call.callIdentifier} · {call.title}
                </Link>
              </li>
            ))}
          </ul>
        )}
        <nav aria-label={tc('pages')}>
          {catalog.page > 1 ? (
            <Link href={`${base}/atamalar?sayfa=${catalog.page - 1}`}>{tc('previous')}</Link>
          ) : null}{' '}
          {catalog.hasNext ? <Link href={`${base}/atamalar?sayfa=${catalog.page + 1}`}>{tc('next')}</Link> : null}
        </nav>
      </section>
    </main>
  );
}
