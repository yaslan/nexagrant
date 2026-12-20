import React from 'react';
import Link from 'next/link';
import { withSystemScope } from '@/lib/system-scope';
import { errorMessage } from '@/lib/errors';
import { getTranslations } from 'next-intl/server';
import { Users } from 'lucide-react';
import { notFound } from 'next/navigation';
import { PlatformAdminRequiredError, requirePlatformAdmin } from '@/lib/tenant';
import {
  parseUserDirectoryParams,
  userDirectoryFindArgs,
  userDirectoryPageCount,
  type SearchParamValue,
  type UserDirectoryParams,
} from '@/lib/admin/user-directory';

/** One platform user as the console shows it. Read-only: no action on this page writes a user. */
interface AdminUserRow {
  id: string;
  name: string | null;
  email: string;
  isPlatformAdmin: boolean;
  deletedAt: Date | null;
  createdAt: Date;
  memberships: number;
}

/** Links keep the search text and the page, so a result page can be bookmarked. */
function pageHref(locale: string, params: UserDirectoryParams, page: number): string {
  const qs = new URLSearchParams();
  if (params.q) qs.set('q', params.q);
  if (page > 1) qs.set('page', String(page));
  const suffix = qs.toString();
  return suffix ? `/${locale}/admin/users?${suffix}` : `/${locale}/admin/users`;
}

/**
 * Platform-wide user list for the admin console (FE-1.6 "kullanıcılar").
 *
 * NG-583: server-side pages of 50 and an e-mail/name search. The old `take: 100` hid
 * every account older than the newest 100, the platform admin included.
 *
 * `User` is a platform table with no RLS, so a plain read is the right scope, the
 * same as the tenant console. Two gates: the admin layout 404s a non-admin session,
 * and the page checks `requirePlatformAdmin()` itself before it reads the rows (the
 * leads page pattern). A failed check becomes a 404. Real rows or an explicit
 * empty/error state, never placeholder users.
 */
export default async function AdminUsersPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale?: string }>;
  searchParams: Promise<{ q?: SearchParamValue; page?: SearchParamValue }>;
}) {
  const { locale = 'tr' } = await params;
  try {
    await requirePlatformAdmin();
  } catch (e) {
    if (e instanceof PlatformAdminRequiredError) notFound();
    throw e;
  }
  const query = parseUserDirectoryParams(await searchParams);
  const t = await getTranslations({ locale, namespace: 'adminUsers' });

  let users: AdminUserRow[] = [];
  let total = 0;
  let loadError: string | null = null;
  try {
    const findArgs = userDirectoryFindArgs(query);
    // The membership count is a tenant-scoped relation, so the read runs under a
    // platform-admin system scope rather than as a bare query on the platform table.
    const result = await withSystemScope('platform-admin', 'admin-users.list', async (tx) => {
      const rows = await tx.user.findMany({
        ...findArgs,
        select: {
          id: true,
          name: true,
          email: true,
          isPlatformAdmin: true,
          deletedAt: true,
          createdAt: true,
          _count: { select: { memberships: true } },
        },
      });
      const count = await tx.user.count({ where: findArgs.where });
      return { rows, count };
    });
    total = result.count;
    const rows = result.rows;
    users = rows.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      isPlatformAdmin: u.isPlatformAdmin,
      deletedAt: u.deletedAt,
      createdAt: u.createdAt,
      memberships: u._count.memberships,
    }));
  } catch (error) {
    console.error(`[AdminUsersPage] DB query failed: ${errorMessage(error)}`);
    loadError = t('loadError');
  }

  const pageCount = userDirectoryPageCount(total);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-surface p-4 sm:p-6 rounded-xl border shadow-2xs">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-ink">{t('title')}</h1>
          <p className="text-xs sm:text-sm text-muted">{t('subtitle')}</p>
        </div>
        <div className="flex items-center space-x-2 bg-surface-hover text-ink border border-border px-3 py-1.5 rounded-lg text-xs font-semibold shrink-0 self-start sm:self-auto">
          <Users className="w-4 h-4 text-ink-2" aria-hidden="true" />
          <span>{t('userCount', { count: total })}</span>
        </div>
      </div>

      <form method="get" role="search" className="flex flex-col sm:flex-row gap-2 sm:items-end">
        <div className="flex-1">
          <label htmlFor="admin-users-q" className="block text-xs font-semibold text-ink-2 mb-1">
            {t('searchLabel')}
          </label>
          <input
            id="admin-users-q"
            name="q"
            type="search"
            defaultValue={query.q}
            placeholder={t('searchPlaceholder')}
            className="w-full bg-surface border border-border rounded-lg px-3 py-2 text-sm text-ink"
          />
        </div>
        <div className="flex gap-2">
          <button
            type="submit"
            className="px-3 py-2 rounded-lg text-sm font-semibold bg-surface-hover text-ink border border-border"
          >
            {t('searchSubmit')}
          </button>
          {query.q && (
            <Link
              href={pageHref(locale, { q: '', page: 1 }, 1)}
              className="px-3 py-2 rounded-lg text-sm font-semibold text-ink-2 border border-border"
            >
              {t('searchClear')}
            </Link>
          )}
        </div>
      </form>

      <div className="bg-surface border rounded-xl shadow-2xs overflow-x-auto">
        <table className="w-full text-left border-collapse text-sm min-w-[640px]">
          <caption className="sr-only">{t('tableCaption')}</caption>
          <thead>
            <tr className="bg-ground border-b text-ink-2 font-semibold">
              <th scope="col" className="p-4">{t('colName')}</th>
              <th scope="col" className="p-4">{t('colEmail')}</th>
              <th scope="col" className="p-4">{t('colRole')}</th>
              <th scope="col" className="p-4">{t('colMemberships')}</th>
              <th scope="col" className="p-4">{t('colStatus')}</th>
              <th scope="col" className="p-4 text-right">{t('colCreatedAt')}</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className="border-b last:border-0 hover:bg-ground transition-colors">
                <td className="p-4 font-semibold text-ink">{u.name || t('noName')}</td>
                <td className="p-4 font-mono text-xs text-ink">{u.email}</td>
                <td className="p-4 text-xs text-ink-2">
                  {u.isPlatformAdmin ? t('roleAdmin') : t('roleUser')}
                </td>
                <td className="p-4 text-xs font-mono text-ink-2">{u.memberships}</td>
                <td className="p-4 text-xs">
                  {u.deletedAt ? t('statusDeleted') : t('statusActive')}
                </td>
                <td className="p-4 text-right text-xs text-muted font-mono">
                  {new Date(u.createdAt).toLocaleDateString(locale)}
                </td>
              </tr>
            ))}
            {users.length === 0 && (
              <tr>
                <td colSpan={6} className="p-6 text-center text-muted text-xs">
                  {loadError || (query.q ? t('noResults') : t('empty'))}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {!loadError && pageCount > 1 && (
        <nav aria-label={t('pagerLabel')} className="flex items-center justify-between gap-4 text-sm">
          {query.page > 1 ? (
            <Link
              href={pageHref(locale, query, query.page - 1)}
              className="px-3 py-1.5 rounded-lg border border-border text-ink"
              rel="prev"
            >
              {t('pagerPrev')}
            </Link>
          ) : (
            <span className="px-3 py-1.5 text-muted">{t('pagerPrev')}</span>
          )}
          <span className="text-xs font-mono text-ink-2">
            {t('pageOf', { page: query.page, pages: pageCount })}
          </span>
          {query.page < pageCount ? (
            <Link
              href={pageHref(locale, query, query.page + 1)}
              className="px-3 py-1.5 rounded-lg border border-border text-ink"
              rel="next"
            >
              {t('pagerNext')}
            </Link>
          ) : (
            <span className="px-3 py-1.5 text-muted">{t('pagerNext')}</span>
          )}
        </nav>
      )}
    </div>
  );
}
