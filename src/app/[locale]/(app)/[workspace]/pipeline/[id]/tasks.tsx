'use client';

import React, { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { AlertTriangle } from 'lucide-react';

import { ZonedDateTime } from '@/components/calls/ZonedDateTime';
import { errorMessage } from '@/lib/errors';
import { useActionErrorText } from '@/lib/hooks/use-action-error-text';
import {
  OPPORTUNITY_TASK_STATUSES,
  toDueInstant,
  type TaskAssignee,
  type TaskEntry,
} from '@/lib/k5-pipeline/opportunity-tasks';

import { createOpportunityTaskAction, updateOpportunityTaskAction, type TaskActionError } from './task-actions';
import { TaskTemplatePanel } from './task-template-panel';
import type { TemplateTitles } from './task-template';

type TaskStatus = (typeof OPPORTUNITY_TASK_STATUSES)[number];

/**
 * NG-464 — tasks on one opportunity: a title, a tenant member, a due date and a status.
 *
 * Rows come from `OpportunityTask` via `page.tsx`; every write goes through a server action and the
 * table is read back with `router.refresh()`, so the screen shows what the database holds. The
 * assignee list is the server's list of members who can reach this card's workspace; the server
 * checks the chosen id again before writing.
 */
export function OpportunityTasks({
  opportunityId,
  tasks,
  assignees,
  locale,
  templateTitles,
}: {
  opportunityId: string;
  tasks: TaskEntry[];
  assignees: TaskAssignee[];
  locale: string;
  templateTitles: TemplateTitles;
}) {
  const t = useTranslations('Pipeline.detail.tasksTab');
  const router = useRouter();
  const errorText = useActionErrorText();

  const [title, setTitle] = useState('');
  const [assignee, setAssignee] = useState('');
  const [due, setDue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const nameOf = (task: TaskEntry) =>
    task.assigneeId ? task.assigneeName || t('unknownUser') : t('unassigned');

  const failed = (code: TaskActionError) => setError(t(`error.${code}`));

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!title.trim()) {
      setError(t('error.TASK_INVALID_INPUT'));
      return;
    }
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const dueInstant = toDueInstant(due, zone);
    if (due && !dueInstant) {
      setError(t('error.TASK_INVALID_INPUT'));
      return;
    }
    startTransition(async () => {
      try {
        const res = await createOpportunityTaskAction({
          opportunityId,
          title: title.trim(),
          assigneeUserId: assignee || null,
          dueAt: dueInstant?.dueAt ?? null,
          dueTz: dueInstant?.dueTz ?? null,
        });
        if (!res.success) return failed(res.error);
        setTitle('');
        setAssignee('');
        setDue('');
        router.refresh();
      } catch (err) {
        setError(errorText(err, () => errorMessage(err, t('error.TASK_SAVE_FAILED'))));
      }
    });
  };

  const handleUpdate = (taskId: string, change: { status?: TaskStatus; assigneeUserId?: string | null }) => {
    setError(null);
    startTransition(async () => {
      try {
        const res = await updateOpportunityTaskAction({ taskId, ...change });
        if (!res.success) return failed(res.error);
        router.refresh();
      } catch (err) {
        setError(errorText(err, () => errorMessage(err, t('error.TASK_SAVE_FAILED'))));
      }
    });
  };

  return (
    <div className="space-y-6" data-testid="opportunity-tasks">
      <TaskTemplatePanel opportunityId={opportunityId} tasks={tasks} templateTitles={templateTitles} />

      <form
        onSubmit={handleCreate}
        data-testid="task-create-form"
        className="bg-ground p-4 rounded-xl border border-border grid grid-cols-1 md:grid-cols-12 gap-3 items-end"
      >
        <div className="md:col-span-5">
          <label htmlFor="task-title" className="block text-xs font-semibold text-ink mb-1">
            {t('field.title')}
          </label>
          <input
            id="task-title"
            type="text"
            required
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            data-testid="task-title"
            className="w-full p-2 bg-surface border border-border rounded-lg text-xs text-ink placeholder:text-muted"
            placeholder={t('field.titlePlaceholder')}
          />
        </div>
        <div className="md:col-span-3">
          <label htmlFor="task-assignee" className="block text-xs font-semibold text-ink mb-1">
            {t('field.assignee')}
          </label>
          <select
            id="task-assignee"
            value={assignee}
            onChange={(e) => setAssignee(e.target.value)}
            data-testid="task-assignee"
            className="w-full p-2 bg-surface border border-border rounded-lg text-xs text-ink"
          >
            <option value="">{t('unassigned')}</option>
            {assignees.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </div>
        <div className="md:col-span-2">
          <label htmlFor="task-due" className="block text-xs font-semibold text-ink mb-1">
            {t('field.due')}
          </label>
          <input
            id="task-due"
            type="datetime-local"
            value={due}
            onChange={(e) => setDue(e.target.value)}
            data-testid="task-due"
            className="w-full p-2 bg-surface border border-border rounded-lg text-xs text-ink"
          />
        </div>
        <div className="md:col-span-2">
          <button
            type="submit"
            disabled={isPending}
            data-testid="task-submit"
            className="w-full bg-accent text-white font-semibold py-2 px-4 rounded-lg text-xs hover:opacity-90 disabled:opacity-50 transition shadow-2xs cursor-pointer"
          >
            {isPending ? t('saving') : t('submit')}
          </button>
        </div>
      </form>

      {error && (
        <div
          role="alert"
          data-testid="task-error"
          className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-800 flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {tasks.length === 0 ? (
        <div
          data-testid="task-empty"
          className="border border-dashed border-border rounded-xl bg-surface px-4 py-8 text-center"
        >
          <p className="text-sm font-semibold text-ink">{t('empty.title')}</p>
          <p className="text-xs text-muted mt-1">{t('empty.hint')}</p>
        </div>
      ) : (
        <div className="border border-border rounded-xl overflow-x-auto bg-surface">
          <table className="w-full text-left text-xs" data-testid="task-table">
            <thead className="bg-ground/60 border-b border-border text-muted">
              <tr>
                <th scope="col" className="px-4 py-2.5 font-semibold uppercase">{t('field.title')}</th>
                <th scope="col" className="px-4 py-2.5 font-semibold uppercase">{t('field.assignee')}</th>
                <th scope="col" className="px-4 py-2.5 font-semibold uppercase">{t('field.due')}</th>
                <th scope="col" className="px-4 py-2.5 font-semibold uppercase">{t('field.status')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {tasks.map((task) => (
                <tr key={task.id} data-testid={`task-row-${task.id}`} className="hover:bg-surface-hover transition-colors">
                  <td className="px-4 py-3 text-ink font-medium" data-testid="task-row-title">
                    {task.title}
                  </td>
                  <td className="px-4 py-3 text-ink-2">
                    <select
                      aria-label={t('field.assignee')}
                      value={task.assigneeId ?? ''}
                      disabled={isPending}
                      onChange={(e) => handleUpdate(task.id, { assigneeUserId: e.target.value || null })}
                      data-testid="task-row-assignee"
                      className="p-1.5 bg-surface border border-border rounded-lg text-xs text-ink"
                    >
                      <option value="">{t('unassigned')}</option>
                      {task.assigneeId && !assignees.some((m) => m.id === task.assigneeId) && (
                        <option value={task.assigneeId}>{nameOf(task)}</option>
                      )}
                      {assignees.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="px-4 py-3 text-ink-2" data-testid="task-row-due">
                    {task.dueAt ? <ZonedDateTime iso={task.dueAt} locale={locale} zone={task.dueTz} /> : t('noDue')}
                  </td>
                  <td className="px-4 py-3">
                    <select
                      aria-label={t('field.status')}
                      value={task.status}
                      disabled={isPending}
                      onChange={(e) => handleUpdate(task.id, { status: e.target.value as TaskStatus })}
                      data-testid="task-row-status"
                      className="p-1.5 bg-surface border border-border rounded-lg text-xs text-ink"
                    >
                      {OPPORTUNITY_TASK_STATUSES.map((s) => (
                        <option key={s} value={s}>
                          {t(`status.${s}`)}
                        </option>
                      ))}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
