'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { generateConceptNoteDraft, saveConceptNote, exportToDocx } from '../server/actions';
import { groundingLevel } from '../server/ungrounded-figures';
import { errorMessage } from '@/lib/errors';
import { useActionErrorText } from '@/lib/hooks/use-action-error-text';

// We'll use standard HTML elements if UI components are missing for brevity, but let's assume they exist
// from shadcn or base-ui per package.json. If they don't, standard works.
// Using standard ones to avoid import errors if shadcn is partially initialized.

interface SchemaItem {
  key: string;
  labelKey: string;
  maxWords: number;
}

interface ConceptNoteEditorProps {
  opportunityId: string;
  templateId: string;
  schema: SchemaItem[];
  initialContent?: Record<string, string>;
  noteId?: string;
  /** NG-456: the opportunity this note belongs to — the editor's way back. */
  backHref: string;
}

export default function ConceptNoteEditor({
  opportunityId,
  templateId,
  schema,
  initialContent = {},
  noteId,
  backHref
}: ConceptNoteEditorProps) {
  const [content, setContent] = useState<Record<string, string>>(initialContent);
  // NG-456 B1: sections drafted without background text that still contain a
  // figure. Set by the last generate; not stored with the note.
  const [needsReview, setNeedsReview] = useState<Record<string, boolean>>({});
  const [currentNoteId, setCurrentNoteId] = useState<string | undefined>(noteId);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  // Result of the last generate / save / export, shown as an in-page band
  // instead of `alert()` (FO-11). Same shape as the pipeline detail bands.
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const t = useTranslations('ConceptNote.editor');
  const errorText = useActionErrorText();

  // NG-456: the draft action answers with a code instead of throwing; a thrown
  // error reaches a production browser as "Minified React error #441", so its
  // message is never printed — only the module gate / role refusals still
  // throw, and they carry a digest `errorText` reads.
  const handleGenerate = async () => {
    setIsGenerating(true);
    setNotice(null);
    try {
      // The action reads the tenant and user from the session.
      const result = await generateConceptNoteDraft(opportunityId, templateId, {});
      if (result.ok) {
        setCurrentNoteId(result.noteId);
        setContent(result.content);
        setNeedsReview(result.needsReview);
        // NG-466 (NG-456 Ö1): a partial draft was saved. Name the sections that were
        // not written and why generation stopped, so the user does not take it for a whole draft.
        if (result.missingSections.length > 0) {
          const labels = result.missingSections
            .map((key) => schema.find((item) => item.key === key)?.labelKey || key)
            .join(', ');
          const reason = result.partialReason ? ` ${t(`draftErrors.${result.partialReason}`)}` : '';
          setNotice({ kind: 'error', text: `${t('partialDraft', { sections: labels })}${reason}` });
        } else {
          // B1: without background documents the numbers and names are the model's
          // own, so the editor says so next to the success message. "Some sections"
          // and "no section" are different warnings (Bulgu 2).
          const level = groundingLevel(result.groundedSections);
          const text =
            level === 'full' ? t('generated') : level === 'partial' ? t('generatedPartlyUngrounded') : t('generatedUngrounded');
          setNotice({ kind: 'ok', text });
        }
      } else if (result.code === 'INVALID_SECTION') {
        const section = result.section ?? '';
        setNotice({
          kind: 'error',
          text: t('invalidSection', { section: schema.find((item) => item.key === section)?.labelKey || section }),
        });
      } else {
        setNotice({
          kind: 'error',
          text: errorText({ digest: result.digest }, () => t(`draftErrors.${result.code}`)),
        });
      }
    } catch (err) {
      setNotice({ kind: 'error', text: errorText(err, () => t('draftErrors.UNKNOWN')) });
    } finally {
      setIsGenerating(false);
    }
  };

  // NG-456: Save is always offered; with no note yet the action creates one,
  // which is what puts it on the concept-note list.
  const handleSave = async () => {
    setIsSaving(true);
    setNotice(null);
    try {
      const result = await saveConceptNote({ noteId: currentNoteId, opportunityId, templateId, content });
      if (result.ok) {
        setCurrentNoteId(result.noteId);
        setNotice({ kind: 'ok', text: t('saved') });
      } else {
        // NG-456 O2: the note's template is no longer available; nothing was saved.
        const key = result.code === 'NOT_FOUND' && result.reason === 'TEMPLATE' ? 'templateUnavailable' : result.code;
        setNotice({ kind: 'error', text: t(`saveErrors.${key}`) });
      }
    } catch (err) {
      setNotice({ kind: 'error', text: errorText(err, () => t('saveErrors.UNKNOWN')) });
    } finally {
      setIsSaving(false);
    }
  };

  const handleExport = async () => {
    if (!currentNoteId) return;
    setIsExporting(true);
    setNotice(null);
    try {
      const base64 = await exportToDocx(currentNoteId);
      const link = document.createElement('a');
      link.href = `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${base64}`;
      link.download = `ConceptNote_${opportunityId}.docx`;
      link.click();
    } catch (err) {
      setNotice({ kind: 'error', text: errorText(err, () => t('failed', { message: errorMessage(err) })) });
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <div className="space-y-6">
      <Link href={backHref} className="inline-block text-sm text-blue-700 hover:underline" data-testid="concept-note-back">
        {t('backToOpportunity')}
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-2xl font-bold">{t('title')}</h2>
        <div className="flex flex-wrap gap-2">
          {!currentNoteId && (
            <button
              type="button"
              onClick={handleGenerate}
              disabled={isGenerating || isSaving}
              className="bg-blue-600 text-white px-4 py-2 rounded-md hover:bg-blue-700 disabled:opacity-50"
            >
              {isGenerating ? t('generating') : t('generate')}
            </button>
          )}
          <button
            type="button"
            onClick={handleSave}
            disabled={isSaving || isGenerating}
            data-testid="concept-note-save"
            className="border border-border bg-surface text-ink-2 px-4 py-2 rounded-md hover:bg-ground disabled:opacity-50"
          >
            {isSaving ? t('saving') : t('save')}
          </button>
          {currentNoteId && (
            <button
              type="button"
              onClick={handleExport}
              disabled={isExporting}
              className="bg-green-600 text-white px-4 py-2 rounded-md hover:bg-green-700 disabled:opacity-50"
            >
              {isExporting ? t('exporting') : t('export')}
            </button>
          )}
        </div>
      </div>
      {notice && (
        <div
          role={notice.kind === 'error' ? 'alert' : 'status'}
          data-testid={`concept-note-${notice.kind === 'error' ? 'error' : 'result'}`}
          className={
            notice.kind === 'error'
              ? 'rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-800 flex items-start gap-2'
              : 'rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 flex items-start gap-2'
          }
        >
          {notice.kind === 'error' ? (
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          )}
          <span>{notice.text}</span>
        </div>
      )}

      <div className="space-y-4">
        {schema.map((section) => (
          <div key={section.key} className="space-y-2">
            <label className="block text-sm font-medium text-ink-2">
              {t('sectionLabel', { label: section.labelKey, max: section.maxWords })}
            </label>
            {needsReview[section.key] && (
              <p data-testid="needs-review" className="text-xs text-amber-700 flex items-center gap-1">
                <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
                <span>{t('sectionNeedsReview')}</span>
              </p>
            )}
            <textarea
              rows={6}
              value={content[section.key] || ''}
              onChange={(e) => setContent({ ...content, [section.key]: e.target.value })}
              placeholder={t('placeholder', { label: section.labelKey })}
              className={`w-full rounded-md shadow-sm focus:border-blue-500 focus:ring-blue-500 border p-3 ${
                needsReview[section.key] ? 'border-amber-500' : 'border-border'
              }`}
            />
            <div className="text-xs text-muted text-right">
              {t('words', {
                count: (content[section.key] || '').split(/\s+/).filter(Boolean).length,
                max: section.maxWords,
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
