'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import { createOpportunity } from '../../pipeline/actions';
import { useActionErrorText } from '@/lib/hooks/use-action-error-text';
import { getWorkspaceRoute } from '@/lib/routes';

export default function AddToPipelineButton({
  workspace,
  locale,
  title,
  topicId,
  buttonLabel,
  addingLabel,
  errorLabel,
  closedLabel,
}: {
  workspace: string;
  locale: string;
  title: string;
  topicId: string;
  buttonLabel: string;
  addingLabel: string;
  errorLabel: string;
  /** NG-700: shown when the server refuses because the call is closed in the database. */
  closedLabel: string;
}) {
  const router = useRouter();
  const [isPending, setIsPending] = React.useState(false);
  const [addError, setAddError] = React.useState<string | null>(null);
  const errorText = useActionErrorText();

  const handleAddToPipeline = async () => {
    setIsPending(true);
    setAddError(null);
    try {
      const res = await createOpportunity({ workspaceSlug: workspace, title, topicId, fromCall: true });
      // NG-658: another click, or another tab, already made the opportunity for this call. Nothing
      // was written; re-render the page, which now links to that opportunity instead of this button.
      if (!res.success && 'error' in res && res.error === 'OPPORTUNITY_EXISTS') {
        router.refresh();
        setIsPending(false);
        return;
      }
      // NG-700: the call closed after the page was drawn; the server refused, nothing was written.
      if (!res.success && 'error' in res && res.error === 'CALL_CLOSED') {
        setAddError(closedLabel);
        setIsPending(false);
        return;
      }
      // A refusal comes back as a value, not a throw (e.g. WORKSPACE_NOT_FOUND):
      // going on to the board would show an opportunity that was never created.
      if (!res.success) {
        setAddError(errorLabel);
        setIsPending(false);
        return;
      }
      router.push(getWorkspaceRoute('pipeline', locale, workspace));
    } catch (e) {
      console.error(e);
      setAddError(errorText(e, errorLabel));
      setIsPending(false);
    }
  };

  return (
    <div>
      {addError && (
        <div
          role="alert"
          className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-800 mb-4"
        >
          {addError}
        </div>
      )}
      <button
        disabled={isPending}
        onClick={handleAddToPipeline}
        className="bg-accent hover:opacity-90 disabled:opacity-50 text-white font-semibold py-2.5 px-6 rounded-lg transition shadow-2xs shrink-0 text-xs sm:text-sm"
      >
        {isPending ? addingLabel : buttonLabel}
      </button>
    </div>
  );
}
