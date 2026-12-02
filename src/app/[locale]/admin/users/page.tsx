import React from 'react';
import { withSystemScope } from '@/lib/system-scope';
import { errorMessage } from '@/lib/errors';
import { getTranslations } from 'next-intl/server';
import { Users } from 'lucide-react';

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

/**
 * Platform-wide user list for the admin console (FE-1.6 "kullanıcılar").
 *
 * `User` is a platform table with no RLS, so a plain read is the right scope, the
 * same as the tenant console. The page is behind the admin layout's check and
 * `requirePlatformAdmin()` as a second gate. Real rows or an explicit empty/error
 * state, never placeholder users.
 */
export default async function AdminUsersPage({
  params,
}: {
  params: Promise<{ locale?: string }>;
}) {
  const { locale = 'tr' } = await params;
  const t = await getTranslations({ locale, namespace: 'adminUsers' });

  let users: AdminUserRow[] = [];
  let loadError: string | null = null;
  try {
    // The membership count is a tenant-scoped relation, so the read runs under a
    // platform-admin system scope rather than as a bare query on the platform table.
    const rows = await withSystemScope('platform-admin', 'admin-users.list', (tx) =>
      tx.user.findMany({
        take: 100,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          name: true,
          email: true,
          isPlatformAdmin: true,
          deletedAt: true,
          createdAt: true,
          _count: { select: { memberships: true } },
        },
      })
    );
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

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-surface p-4 sm:p-6 rounded-xl border shadow-2xs">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-ink">{t('title')}</h1>
          <p className="text-xs sm:text-sm text-muted">{t('subtitle')}</p>
        </div>
        <div className="flex items-center space-x-2 bg-surface-hover text-ink border border-border px-3 py-1.5 rounded-lg text-xs font-semibold shrink-0 self-start sm:self-auto">
          <Users className="w-4 h-4 text-ink-2" aria-hidden="true" />
          <span>{t('userCount', { count: users.length })}</span>
        </div>
      </div>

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
                  {loadError || t('empty')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
