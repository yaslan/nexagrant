'use client';

import React, { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';

import type { TaskEntry } from '@/lib/k5-pipeline/opportunity-tasks';

import { createOpportunityTaskAction, type TaskActionError } from './task-actions';
import { TASK_TEMPLATE_STEP_IDS, distinctReasons, planTemplateTasks, type TemplateTitles } from './task-template';

interface Summary {
  created: number;
  existing: number;
  failed: TaskActionError[];
}

/**
 * NG-626 — "Şablondan görevleri oluştur": the T-6 plan template as real tasks.
 *
 * The plan is worked out from the card as the server rendered it, and each missing step goes
 * through the existing create action, one after another. A step that fails does not stop the
 * others; the summary says how many were created, how many were already there, and why the rest
 * failed (the message catalog's text, never the raw error). A ref blocks a second run started
 * before the first one finishes (double click). Two tabs on the same card, each with a stale list,
 * cannot create a step twice: the server locks the card and answers "already there" for a step it
 * finds (`createTemplateTaskOnce`), and that answer is counted as existing here.
 */
export function TaskTemplatePanel({
  opportunityId,
  tasks,
  templateTitles,
}: {
  opportunityId: string;
  tasks: TaskEntry[];
  templateTitles: TemplateTitles;
}) {
  const t = useTranslations('Pipeline.detail.tasksTab.template');
  const tTasks = useTranslations('Pipeline.detail.tasksTab');
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [summary, setSummary] = useState<Summary | null>(null);

  const plan = planTemplateTasks({
    currentTitles: { t6: t('steps.t6'), t5: t('steps.t5'), t4: t('steps.t4') },
    knownTitles: templateTitles,
    existingTitles: tasks.map((task) => task.title),
  });
  const present = new Set(plan.present);
  const allPresent = plan.toCreate.length === 0;

  const label = (id: (typeof TASK_TEMPLATE_STEP_IDS)[number]) => `T-${id.slice(1)}`;

  const run = async () => {
    if (busyRef.current || allPresent) return;
    busyRef.current = true;
    setBusy(true);
    setSummary(null);
    try {
      let created = 0;
      // Steps the server found already on the card (another tab got there first): counted as existing.
      let existing = plan.present.length;
      const failed: TaskActionError[] = [];
      for (const step of plan.toCreate) {
        try {
          const res = await createOpportunityTaskAction({
            opportunityId,
            title: step.title,
            assigneeUserId: null,
            dueAt: null,
            dueTz: null,
            templateStepId: step.id,
          });
          if (!res.success) failed.push(res.error);
          else if (res.created === false) existing += 1;
          else created += 1;
        } catch {
          failed.push('TASK_SAVE_FAILED');
        }
      }
      setSummary({ created, existing, failed });
      router.refresh();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const messages: string[] = [];
  if (summary) {
    if (summary.created > 0) messages.push(t('summary.created', { count: summary.created }));
    if (summary.existing > 0) messages.push(t('summary.existing', { count: summary.existing }));
    if (summary.failed.length > 0) {
      // Every distinct reason, not only the first one: a T-5 save failure and a T-4 "not found" both show.
      const reasons = distinctReasons(summary.failed)
        .map((code) => tTasks(`error.${code}`))
        .join(' ');
      messages.push(t('summary.failed', { count: summary.failed.length, reason: reasons }));
    }
  }

  return (
    <section
      aria-labelledby="task-template-title"
      data-testid="task-template"
      className="bg-ground p-4 rounded-xl border border-border space-y-3"
    >
      <h3 id="task-template-title" className="text-sm font-semibold text-ink">
        {t('title')}
      </h3>
      <p className="text-xs text-muted">{t('note')}</p>

      <ul className="space-y-2" data-testid="task-template-steps">
        {TASK_TEMPLATE_STEP_IDS.map((id) => (
          <li
            key={id}
            data-testid={`task-template-step-${id}`}
            className="flex items-center justify-between gap-3 bg-surface p-2.5 rounded-lg border border-border text-xs"
          >
            <span className="flex items-center gap-2.5 text-ink-2">
              <span className="font-mono text-muted">{label(id)}</span>
              <span>{t(`steps.${id}`)}</span>
            </span>
            <span
              data-testid={`task-template-state-${id}`}
              className={
                present.has(id)
                  ? 'shrink-0 rounded-full bg-emerald-50 px-2 py-0.5 text-emerald-800'
                  : 'shrink-0 rounded-full bg-ground px-2 py-0.5 text-muted'
              }
            >
              {present.has(id) ? t('linked') : t('notLinked')}
            </span>
          </li>
        ))}
      </ul>

      <div className="flex flex-wrap items-center gap-3">
        {/*
          aria-disabled, not disabled: a disabled button drops keyboard focus, so a keyboard user who
          pressed it would lose their place. `run` ignores clicks, Enter and Space while busy or
          when nothing is left to create (busyRef + allPresent).
        */}
        <button
          type="button"
          onClick={run}
          aria-disabled={busy || allPresent}
          data-testid="task-template-create"
          className={`bg-accent text-white font-semibold py-2 px-4 rounded-lg text-xs transition shadow-2xs ${
            busy || allPresent ? 'opacity-50 cursor-not-allowed' : 'hover:opacity-90 cursor-pointer'
          }`}
        >
          {busy ? t('creating') : t('create')}
        </button>
        {allPresent && <p className="text-xs text-muted">{t('allPresent')}</p>}
      </div>

      {/* Always in the DOM, so the screen reader's live region exists before the summary is written into it. */}
      <p role="status" data-testid="task-template-summary" className="text-xs text-ink-2">
        {messages.join(' ')}
      </p>
    </section>
  );
}
