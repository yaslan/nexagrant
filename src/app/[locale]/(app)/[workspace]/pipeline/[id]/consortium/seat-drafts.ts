import { buildMailto, fillTemplate, type OutreachTemplateId } from '@/modules/m1/outreach';
import { outreachStepKind, outreachTemplateFor } from '@/modules/m8/server/outreach-schedule';
import type { DraftedOutreachStep } from '@/modules/m8/server/outreach-drafts';

/**
 * NG-422 (K2-3): what the consortium screen shows for a DRAFTED step. The text is written from
 * the m1 first-contact template (`invite` on day 1, `followup` on the reminders) and nothing is
 * sent: `mailto` opens the user's own mail client with an EMPTY recipient, because a seat holds no
 * address to send to (docs/DATA_MODEL.md §38).
 */

export type DraftKind = 'INVITE' | 'REMINDER';

export interface SeatDraftView {
  id: string;
  kind: DraftKind;
  /** UTC instant as ISO text; the client formats it in the user's time zone. */
  dueAt: string;
  subject: string;
  body: string;
  mailto: string;
}

export type OutreachTemplateSet = Record<OutreachTemplateId, { subject: string; body: string }>;

export interface DraftValues {
  /** The invited organisation's name. Empty leaves `{institution}` visible in the text. */
  institution: string;
  /** The call identifier, e.g. "HORIZON-CL5-2024-D3-01-05". Empty leaves `{callCode}` visible. */
  callCode: string;
  /** The opportunity's title. Empty leaves `{projectTitle}` visible. */
  projectTitle: string;
}

/** The view of one step, or null for a step that has no draft text (the close step). */
export function buildSeatDraftView(
  step: DraftedOutreachStep,
  templates: OutreachTemplateSet,
  values: DraftValues,
): SeatDraftView | null {
  const templateId = outreachTemplateFor(step.day);
  if (templateId === null) return null;
  const kindOfStep = outreachStepKind(step.day);
  if (kindOfStep === 'CLOSE') return null;

  const template = templates[templateId];
  const subject = fillTemplate(template.subject, values);
  const body = fillTemplate(template.body, values);
  return {
    id: step.id,
    kind: kindOfStep === 'INVITE' ? 'INVITE' : 'REMINDER',
    dueAt: step.dueAt.toISOString(),
    subject,
    body,
    mailto: buildMailto(subject, body),
  };
}

/**
 * Views for every DRAFTED step, grouped by seat id. A step whose template is missing or that has
 * no draft text is left out; the rest of the seat still shows. `valuesFor` gets the step, so the
 * institution is the step's own organisation (NG-422 K1-1), not the seat's current one.
 */
export function buildSeatDrafts(
  stepsBySeat: Record<string, readonly DraftedOutreachStep[]>,
  templates: OutreachTemplateSet,
  valuesFor: (step: DraftedOutreachStep) => DraftValues,
): Record<string, SeatDraftView[]> {
  const out: Record<string, SeatDraftView[]> = {};
  for (const [seatId, steps] of Object.entries(stepsBySeat)) {
    const views: SeatDraftView[] = [];
    for (const step of steps) {
      const view = buildSeatDraftView(step, templates, valuesFor(step));
      if (view) views.push(view);
    }
    if (views.length > 0) out[seatId] = views;
  }
  return out;
}
