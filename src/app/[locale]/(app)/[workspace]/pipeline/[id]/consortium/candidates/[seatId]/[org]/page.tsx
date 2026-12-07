import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getFormatter, getTranslations } from 'next-intl/server';

import { Badge, Status } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { loadCandidateProfile, type CandidateStanding } from '@/lib/contact-log/candidate-profile';
import { errorMessage } from '@/lib/errors';
import { moduleGate } from '@/lib/modules/guard';
import { requireTenantPageRole } from '@/lib/page-role';

/**
 * NG-18 (FE-3.2) — the profile of one consortium candidate and its contact history.
 *
 * Display only. What the viewer may see (contact details before acceptance, the duplicate
 * warning without the other consortium) is decided by the server reader
 * (src/lib/contact-log/candidate-profile.ts); this page renders the answer and has no copy of
 * those rules. A `contacts: null` answer is the hidden state.
 */

const STANDING_TONE: Record<CandidateStanding, 'neutral' | 'accent' | 'ok' | 'bad'> = {
  listed: 'neutral',
  invited: 'accent',
  accepted: 'ok',
  declined: 'bad',
};

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export default async function CandidateProfilePage({
  params,
}: {
  params: Promise<{ id: string; locale: string; workspace: string; seatId: string; org: string }>;
}) {
  const { id, locale, workspace, seatId, org } = await params;
  const scope = await requireTenantPageRole(locale, 'view_proposal');
  const locked = await moduleGate('M8', locale);
  if (locked) return locked;

  const t = await getTranslations({ locale, namespace: 'CandidateProfile' });
  const tConsortium = await getTranslations({ locale, namespace: 'Consortium' });
  const format = await getFormatter({ locale });
  const backHref = `/${locale}/${workspace}/pipeline/${id}/consortium`;

  let profile: Awaited<ReturnType<typeof loadCandidateProfile>>;
  try {
    profile = await loadCandidateProfile(scope, { opportunityId: id, seatId, orgKey: decodeSegment(org) });
  } catch (e) {
    console.error(`[CandidateProfilePage] read failed for ${id}/${seatId}: ${errorMessage(e)}`);
    return (
      <div className="max-w-3xl mx-auto py-8 sm:px-4">
        <div role="alert" className="border border-amber-200 bg-amber-50 text-amber-900 text-sm rounded-lg p-4">
          {t('queryFailed')}
        </div>
      </div>
    );
  }
  if (!profile) return notFound();

  const { organization, seat, standing, contacts, history, duplicate } = profile;
  const roleLabel = tConsortium.has(`role.${seat.roleKey}`) ? tConsortium(`role.${seat.roleKey}`) : tConsortium('role.unknown');

  return (
    <div className="max-w-3xl mx-auto py-8 sm:px-4 space-y-6" data-testid="candidate-profile">
      <div>
        <Link href={backHref} className="inline-flex min-h-11 items-center text-muted hover:text-ink">
          ← {t('back')}
        </Link>
      </div>

      <header className="space-y-2">
        <p className="text-sm text-muted">{t('eyebrow', { title: profile.opportunity.title })}</p>
        <h1 className="text-2xl font-bold font-heading text-ink" data-testid="candidate-profile-name">
          {organization.name}
        </h1>
        <div className="flex flex-wrap items-center gap-2">
          {organization.shortName && <Badge>{organization.shortName}</Badge>}
          {organization.country && <Badge>{organization.country}</Badge>}
          <Badge tone="accent">{roleLabel}</Badge>
          <Badge tone={STANDING_TONE[standing]}>{t(`standing.${standing}`)}</Badge>
          {profile.score !== null && (
            <Badge>{tConsortium('scoreOutOf', { score: format.number(profile.score, { maximumFractionDigits: 1 }) })}</Badge>
          )}
        </div>
      </header>

      {duplicate && (
        <div
          role="status"
          data-testid="candidate-duplicate-warning"
          className="rounded-xl border border-amber-ink/30 bg-amber/15 p-4 text-sm text-amber-ink"
        >
          <Status tone="warn">{t('duplicate.title')}</Status>
          <p className="mt-1">{t('duplicate.body')}</p>
        </div>
      )}

      <Card aria-labelledby="candidate-contact-heading">
        <h2 id="candidate-contact-heading" className="text-base font-semibold text-ink mb-3">
          {t('contact.title')}
        </h2>
        {contacts === null ? (
          <p data-testid="candidate-contact-hidden" className="text-sm text-ink-2">
            {t('contact.hidden')}
          </p>
        ) : contacts.length === 0 ? (
          <p data-testid="candidate-contact-visible" className="text-sm text-ink-2">
            {t('contact.none')}
          </p>
        ) : (
          <ul data-testid="candidate-contact-visible" className="divide-y divide-border">
            {contacts.map((c) => (
              <li key={c.id} className="py-3 first:pt-0 last:pb-0">
                <p className="font-semibold text-ink">{c.fullName}</p>
                {c.title && <p className="text-sm text-muted">{c.title}</p>}
                <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                  {c.email && (
                    <>
                      <dt className="text-muted">{t('contact.email')}</dt>
                      <dd className="min-w-0 break-all">
                        <a href={`mailto:${c.email}`} className="text-accent-ink underline">
                          {c.email}
                        </a>
                      </dd>
                    </>
                  )}
                  {c.phone && (
                    <>
                      <dt className="text-muted">{t('contact.phone')}</dt>
                      <dd className="tabular-nums">{c.phone}</dd>
                    </>
                  )}
                </dl>
                {c.doNotContact && (
                  <p className="mt-2">
                    <Badge tone="bad">{t('contact.doNotContact')}</Badge>
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card aria-labelledby="candidate-history-heading">
        <h2 id="candidate-history-heading" className="text-base font-semibold text-ink mb-3">
          {t('history.title')}
        </h2>
        {history.length === 0 ? (
          <p data-testid="candidate-history-empty" className="text-sm text-ink-2">
            {t('history.empty')}
          </p>
        ) : (
          <ol className="space-y-3">
            {history.map((h) => (
              <li key={h.id} data-testid="candidate-history-item" className="rounded-lg border border-border bg-ground p-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                  <Badge>{t(`channel.${h.channel}`)}</Badge>
                  <time dateTime={h.contactedAt}>
                    {format.dateTime(new Date(h.contactedAt), { dateStyle: 'medium', timeStyle: 'short' })}
                  </time>
                  {h.personName && <span className="font-semibold text-ink-2">{h.personName}</span>}
                </div>
                {h.summary === null ? (
                  <p data-testid="candidate-history-summary-hidden" className="mt-2 text-sm italic text-muted">
                    {t('history.summaryHidden')}
                  </p>
                ) : (
                  <p className="mt-2 text-sm text-ink whitespace-pre-line break-words">{h.summary}</p>
                )}
              </li>
            ))}
          </ol>
        )}
        <p className="mt-3 text-xs text-muted">{t('history.note')}</p>
      </Card>
    </div>
  );
}
