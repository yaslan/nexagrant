import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { CircleAlert, CircleCheck } from 'lucide-react';
import { emailOptOutSecret } from '@/lib/env';
import { verifyResubscribeToken } from '@/lib/email/opt-out';

type PageProps = {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params }: Pick<PageProps, 'params'>): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'EmailOptOut' });
  // The address bar holds a signed token: no index, and no Referer to carry it off.
  return { title: t('title'), robots: { index: false, follow: false }, referrer: 'no-referrer' };
}

/**
 * NG-502 B-1 — the page a lift link opens (from the result page, or from the mail of the request
 * form). GET records nothing: the button POSTs to /api/email/resubscribe, which does the lift.
 */
export default async function EmailResubscribePage({ params, searchParams }: PageProps) {
  const { locale: raw } = await params;
  const locale = raw === 'en' ? 'en' : 'tr';
  const query = await searchParams;
  const t = await getTranslations({ locale, namespace: 'EmailOptOut' });

  const status = typeof query.status === 'string' ? query.status : '';
  const secret = emailOptOutSecret();
  const token = typeof query.t === 'string' ? query.t : '';
  const payload = status === '' && secret ? verifyResubscribeToken(token, secret) : null;
  const invalid = status === '' && !payload;

  return (
    <div className="flex-1 flex flex-col bg-background text-ink">
      <main id="main" className="flex-1 w-full max-w-2xl mx-auto px-edge sm:px-4 py-12 sm:py-16">
        <section
          data-testid="email-resubscribe"
          className={`rounded-xl border bg-surface p-6 ${status === 'done' ? 'border-ok' : invalid || status === 'invalid' ? 'border-bad' : 'border-border'}`}
        >
          {status === 'done' ? (
            <>
              <CircleCheck className="h-8 w-8 text-ok" aria-hidden="true" />
              <h1 className="mt-3 text-xl font-semibold">{t('done.resubscribe.heading')}</h1>
              <p className="mt-2">{t('done.resubscribe.body')}</p>
            </>
          ) : status === 'busy' ? (
            <>
              <CircleAlert className="h-8 w-8 text-bad" aria-hidden="true" />
              <h1 className="mt-3 text-xl font-semibold">{t('busy.heading')}</h1>
              <p className="mt-2">{t('busy.body')}</p>
            </>
          ) : status === 'error' ? (
            // NG-556 Ö-3: the lift POST failed on the server (e.g. the database); nothing was lifted.
            <>
              <CircleAlert className="h-8 w-8 text-bad" aria-hidden="true" />
              <h1 className="mt-3 text-xl font-semibold">{t('error.heading')}</h1>
              <p className="mt-2">{t('error.body')}</p>
            </>
          ) : invalid || status === 'invalid' ? (
            <>
              <CircleAlert className="h-8 w-8 text-bad" aria-hidden="true" />
              <h1 className="mt-3 text-xl font-semibold">{t('invalidHeading')}</h1>
              <p className="mt-2">{t('invalidBody')}</p>
            </>
          ) : payload ? (
            <form method="post" action={`/api/email/resubscribe?t=${encodeURIComponent(token)}`}>
              <h1 className="text-xl font-semibold">{t('lift.confirm.heading')}</h1>
              <p className="mt-2">{t('lift.confirm.body')}</p>
              <input type="hidden" name="confirm" value="1" />
              <input type="hidden" name="locale" value={locale} />
              <button
                type="submit"
                data-testid="email-resubscribe-confirm"
                className="mt-4 rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground"
              >
                {t('lift.confirm.button')}
              </button>
            </form>
          ) : null}
        </section>
      </main>
    </div>
  );
}
