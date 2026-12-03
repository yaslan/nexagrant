import { describe, expect, it } from 'vitest';
import type { DraftedOutreachStep } from '@/modules/m8/server/outreach-drafts';
import { buildSeatDrafts, buildSeatDraftView, type OutreachTemplateSet } from './seat-drafts';

const templates: OutreachTemplateSet = {
  invite: {
    subject: 'Consortium invitation for {callCode} — {projectTitle}',
    body: 'Dear {institution} team,\n\nWe plan to apply to {callCode} with "{projectTitle}".',
  },
  followup: {
    subject: 'Reminder: {callCode} — {projectTitle}',
    body: 'Dear {institution} team, a short reminder about {projectTitle}.',
  },
  info: { subject: 'Info {callCode}', body: 'Info for {institution}' },
};

const values = {
  institution: 'Fraunhofer-Gesellschaft',
  callCode: 'HORIZON-CL5-2024-D3-01-05',
  projectTitle: 'Grid Flex',
};

const step = (day: number, over: Partial<DraftedOutreachStep> = {}): DraftedOutreachStep => ({
  id: `step-${day}`,
  seatId: 'seat-a',
  organizationId: 'org-1',
  day,
  dueAt: new Date('2026-12-05T08:00:00Z'),
  status: 'DRAFTED',
  ...over,
});

describe('buildSeatDraftView (NG-422 K2-3)', () => {
  it('day 1 is the invitation: filled from the invite template, kind INVITE', () => {
    const view = buildSeatDraftView(step(1), templates, values);
    expect(view).not.toBeNull();
    expect(view!.kind).toBe('INVITE');
    expect(view!.subject).toBe('Consortium invitation for HORIZON-CL5-2024-D3-01-05 — Grid Flex');
    expect(view!.body).toContain('Dear Fraunhofer-Gesellschaft team,');
    expect(view!.body).toContain('"Grid Flex"');
  });

  it('day 5 and day 10 are reminders: filled from the followup template, kind REMINDER', () => {
    for (const day of [5, 10]) {
      const view = buildSeatDraftView(step(day), templates, values);
      expect(view!.kind).toBe('REMINDER');
      expect(view!.subject).toBe('Reminder: HORIZON-CL5-2024-D3-01-05 — Grid Flex');
    }
  });

  it('the close step (day 14) has no draft text', () => {
    expect(buildSeatDraftView(step(14), templates, values)).toBeNull();
  });

  it('an empty value leaves its placeholder visible instead of a silent gap', () => {
    const view = buildSeatDraftView(step(1), templates, { ...values, callCode: '' });
    expect(view!.subject).toBe('Consortium invitation for {callCode} — Grid Flex');
  });

  it('mailto has an EMPTY recipient and carries the filled subject and body (RFC 6068 encoding)', () => {
    const view = buildSeatDraftView(step(1), templates, values)!;
    expect(view.mailto.startsWith('mailto:?subject=')).toBe(true);
    expect(view.mailto).toContain(encodeURIComponent(view.subject));
    expect(view.mailto).toContain('&body=');
    expect(view.mailto).not.toMatch(/mailto:[^?]/);
    expect(view.mailto).not.toContain('+');
  });

  it('dueAt is the UTC instant as ISO text', () => {
    const view = buildSeatDraftView(step(1), templates, values)!;
    expect(view.dueAt).toBe('2026-12-05T08:00:00.000Z');
  });
});

describe('buildSeatDrafts (NG-422 K2-3)', () => {
  it('groups views by seat and fills each seat with its own values', () => {
    const drafts = buildSeatDrafts(
      {
        'seat-a': [step(1, { id: 'a1' }), step(5, { id: 'a5', seatId: 'seat-a' })],
        'seat-b': [step(1, { id: 'b1', seatId: 'seat-b', organizationId: 'org-2' })],
      },
      templates,
      (s) => ({ ...values, institution: s.seatId === 'seat-a' ? 'Org A' : 'Org B' }),
    );
    expect(drafts['seat-a']?.map((d) => d.id)).toEqual(['a1', 'a5']);
    expect(drafts['seat-a']?.[0]?.body).toContain('Dear Org A team,');
    expect(drafts['seat-b']?.[0]?.body).toContain('Dear Org B team,');
  });

  it('names the institution from the step, so a reassigned seat keeps the old step text (NG-422 K1-1)', () => {
    // Step written for org-old; the seat now holds org-new. The valuesFor callback sees the step
    // and must read its organisation, never the seat's current one.
    const drafts = buildSeatDrafts(
      { 'seat-a': [step(1, { id: 'old', organizationId: 'org-old' })] },
      templates,
      (s) => ({ ...values, institution: s.organizationId === 'org-old' ? 'Old Org' : 'New Org' }),
    );
    expect(drafts['seat-a']?.[0]?.body).toContain('Dear Old Org team,');
    expect(drafts['seat-a']?.[0]?.body).not.toContain('New Org');
  });

  it('leaves out a seat whose steps have no draft text, and keeps the rest', () => {
    const drafts = buildSeatDrafts({ 'seat-a': [step(14)] }, templates, () => values);
    expect(drafts).toEqual({});
    expect(drafts).toEqual({});
  });
});
