'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

/** Shared button look of the outreach screens (partner page and consortium drafts). */
export const outreachButtonClass =
  'inline-flex items-center justify-center rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent';

/**
 * Copies `text` to the clipboard. Shared by PartnerOutreach and FirstMessageDelivery (NG-524 fix1):
 * the too-long mailto hint points at this button, so every screen that shows the hint renders one.
 * Status words come from the PartnerOutreach namespace (copied, copyFailed).
 */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const t = useTranslations('PartnerOutreach');
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
  }

  return (
    <span className="inline-flex items-center gap-2">
      <button type="button" onClick={copy} className={outreachButtonClass} data-testid="outreach-copy">
        {state === 'copied' ? t('copied') : label}
      </button>
      <span role="status" aria-live="polite" className="text-xs text-muted">
        {state === 'failed' ? t('copyFailed') : ''}
      </span>
    </span>
  );
}
