import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { PRODUCT_NAME } from '@/lib/brand';
import { withTenant } from '@/lib/db';
import { missingFirstMessageFields, type FirstMessageField } from '@/lib/email/first-contact';
import { requireTenantPageRole } from '@/lib/page-role';
import { getWorkspaceRoute } from '@/lib/routes';

import { firstContactFieldsFromSettings } from '../../pipeline/[id]/consortium/first-message-control';

import FirstMessageSettingsForm from './first-message-form';

/**
 * NG-511: Settings → First message (tr `/ayarlar/ilk-mesaj`). The five lawyer Q7 parts of a first
 * message, typed once by the tenant owner or admin. The door is `send_first_message` (TENANT_OWNER,
 * TENANT_ADMIN): any other role gets the 403 screen before the tenant is read.
 */

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'settings.firstMessage' });
  return { title: `${t('title')} — ${PRODUCT_NAME}` };
}

export default async function FirstMessageSettingsPage({
  params,
}: {
  params: Promise<{ locale: string; workspace: string }>;
}) {
  const { locale, workspace } = await params;
  const scope = await requireTenantPageRole(locale, 'send_first_message');
  const t = await getTranslations({ locale, namespace: 'settings.firstMessage' });
  const tField = await getTranslations({ locale, namespace: 'FirstContact.fields' });

  const settings = await withTenant(scope.tenantId, (tx) =>
    tx.tenant.findUnique({ where: { id: scope.tenantId }, select: { settings: true } })
  );
  const values = firstContactFieldsFromSettings(settings?.settings) ?? {};
  // The opt-out link is created by the server (withOptOut), never typed here: it is not a missing part.
  const missing: FirstMessageField[] = missingFirstMessageFields(values).filter((name) => name !== 'optOutUrl');
  const fieldsLabel = (names: FirstMessageField[]) => names.map((name) => tField(name)).join(', ');

  return (
    <div className="max-w-3xl mx-auto py-8 sm:px-6 space-y-8">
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

      <section aria-labelledby="first-message-form-heading" className="bg-surface border border-border rounded-2xl p-6 shadow-2xs">
        <h2 id="first-message-form-heading" className="text-xl font-semibold mb-4 text-ink">
          {t('form.title')}
        </h2>
        {missing.length > 0 ? (
          <p data-testid="first-message-settings-missing" role="status" className="text-sm text-amber-900 dark:text-amber-200 mb-4">
            {t('missing', { fields: fieldsLabel(missing) })}
          </p>
        ) : (
          <p data-testid="first-message-settings-complete" role="status" className="text-sm text-emerald-800 dark:text-emerald-200 mb-4">
            {t('complete')}
          </p>
        )}
        <FirstMessageSettingsForm
          defaults={{
            senderOrganization: values.senderOrganization ?? '',
            senderPerson: values.senderPerson ?? '',
            dataSource: values.dataSource ?? '',
            purpose: values.purpose ?? '',
            privacyPolicyUrl: values.privacyPolicyUrl ?? '',
          }}
        />
        <p className="text-xs text-muted mt-4">{t('optOutNote')}</p>
      </section>
    </div>
  );
}
