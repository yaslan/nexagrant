import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { CircleAlert, CircleCheck } from 'lucide-react';

type PageProps = {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params }: Pick<PageProps, 'params'>): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'EmailOptOut' });
  return { title: t('request.title'), robots: { index: false, follow: false }, referrer: 'no-referrer' };
}

/**
 * NG-502 B-1 (B) — the public form that asks for a lift link by address. The answer is the same
 * whether the address is blocked or not (see /api/email/resubscribe-request); this page only
 * shows that answer.
 */
export default async function EmailResubscribeRequestPage({ params, searchParams }: PageProps) {
  const { locale: raw } = await params;
  const locale = raw === 'en' ? 'en' : 'tr';
  const query = await searchParams;
  const t = await getTranslations({ locale, namespace: 'EmailOptOut' });
  const status = typeof query.status === 'string' ? query.status : '';

  return (
    <div className="flex-1 flex flex-col bg-background text-ink">
      <main id="main" className="flex-1 w-full max-w-2xl mx-auto px-edge sm:px-4 py-12 sm:py-16">
        <section data-testid="email-resubscribe-request" className="rounded-xl border border-border bg-surface p-6">
          {status === 'sent' ? (
            <>
              <CircleCheck className="h-8 w-8 text-ok" aria-hidden="true" />
              <p className="mt-3" data-testid="email-resubscribe-request-sent">{t('request.sent')}</p>
            </>
          ) : (
            <>
              <h1 className="text-xl font-semibold">{t('request.title')}</h1>
              <p className="mt-2">{t('request.intro')}</p>
              {status === 'invalid' ? (
                <p className="mt-2 flex items-center gap-2 text-bad" data-testid="email-resubscribe-request-invalid">
                  <CircleAlert className="h-4 w-4" aria-hidden="true" />
                  {t('request.invalidEmail')}
                </p>
              ) : null}
              <form method="post" action="/api/email/resubscribe-request" className="mt-4 flex flex-col gap-3">
                <label className="flex flex-col gap-1">
                  <span>{t('request.emailLabel')}</span>
                  <input
                    type="email"
                    name="email"
                    required
                    autoComplete="email"
                    maxLength={254}
                    data-testid="email-resubscribe-request-email"
                    className="rounded-md border border-border bg-background px-3 py-2"
                  />
                </label>
                <input type="hidden" name="locale" value={locale} />
                <button
                  type="submit"
                  data-testid="email-resubscribe-request-submit"
                  className="self-start rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground"
                >
                  {t('request.submit')}
                </button>
              </form>
            </>
          )}
        </section>
      </main>
    </div>
  );
}
