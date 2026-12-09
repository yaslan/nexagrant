'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { hideLeadContactAction } from '../actions';

/**
 * NG-516 Faz 2: "Kişiyi kaldır" for administrators only (the page decides who sees it). The
 * dialog says the removal is permanent after `purgeDays`; there is no restore (K-591271 = A).
 */
export function HideLeadContactButton({ leadContactId, purgeDays }: { leadContactId: string; purgeDays: number }) {
  const t = useTranslations('m18.lead');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const confirm = () =>
    start(async () => {
      const result = await hideLeadContactAction({ leadContactId });
      if (result.ok) {
        setError(null);
        setOpen(false);
        router.refresh();
      } else {
        setError(t('hideContactFailed'));
      }
    });

  return (
    <>
      <Button variant="danger" size="sm" onClick={() => setOpen(true)}>
        {t('hideContact')}
      </Button>
      <Modal
        open={open}
        onClose={() => {
          // While the action runs, X and Esc must not close the dialog: the error would have nowhere to show.
          if (!pending) setOpen(false);
        }}
        title={t('hideContactTitle')}
        closeLabel={t('hideContactClose')}
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={pending}>
              {t('hideContactCancel')}
            </Button>
            <Button variant="danger" onClick={confirm} disabled={pending}>
              {t('hideContactConfirm')}
            </Button>
          </>
        }
      >
        <p>{t('hideContactBody', { days: purgeDays })}</p>
        {error ? (
          <p role="alert" className="mt-3 text-red-700">
            {error}
          </p>
        ) : null}
      </Modal>
    </>
  );
}
