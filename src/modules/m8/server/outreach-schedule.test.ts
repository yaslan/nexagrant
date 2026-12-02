import { describe, expect, it } from 'vitest';
import { outreachAutoSendEnabled } from '@/lib/env';
import {
  MAX_OUTREACH_REMINDERS,
  OUTREACH_DAYS,
  buildOutreachSchedule,
  outreachStepKind,
  outreachTemplateFor,
  planOutreachSeries,
  seatOutcome,
} from './outreach-schedule';

/** NG-53 (BE-12, spec §6): the pure rules of the seat-invitation follow-up calendar. */

const INVITED_AT = new Date('2026-12-02T09:30:00.000Z');
const DAY = 86_400_000;

describe('buildOutreachSchedule — day 1/5/10/14', () => {
  it('opens four steps on days 1, 5, 10 and 14, day 1 being the invitation day', () => {
    const steps = buildOutreachSchedule(INVITED_AT);
    expect(steps.map((s) => s.day)).toEqual([1, 5, 10, 14]);
    expect(steps.map((s) => s.dueAt.toISOString())).toEqual([
      '2026-12-02T09:30:00.000Z',
      '2026-12-06T09:30:00.000Z',
      '2026-12-11T09:30:00.000Z',
      '2026-12-15T09:30:00.000Z',
    ]);
  });

  it('holds at most two reminders: one invitation, two reminders, one close', () => {
    const kinds = buildOutreachSchedule(INVITED_AT).map((s) => outreachStepKind(s.day));
    expect(kinds).toEqual(['INVITE', 'REMINDER', 'REMINDER', 'CLOSE']);
    expect(kinds.filter((k) => k === 'REMINDER')).toHaveLength(MAX_OUTREACH_REMINDERS);
    expect(MAX_OUTREACH_REMINDERS).toBe(2);
    expect(OUTREACH_DAYS).toHaveLength(4);
  });

  it('drafts the invitation from the invite template, reminders from followup, the close from none', () => {
    expect(OUTREACH_DAYS.map((d) => outreachTemplateFor(d))).toEqual(['invite', 'followup', 'followup', null]);
  });

  it('dues are whole days after the invite, in UTC', () => {
    const [d1, d5, d10, d14] = buildOutreachSchedule(INVITED_AT);
    expect(d5!.dueAt.getTime() - d1!.dueAt.getTime()).toBe(4 * DAY);
    expect(d10!.dueAt.getTime() - d1!.dueAt.getTime()).toBe(9 * DAY);
    expect(d14!.dueAt.getTime() - d1!.dueAt.getTime()).toBe(13 * DAY);
  });
});

describe('seatOutcome — the answer is read from the seat', () => {
  const ORG = 'pic-1';
  it('INVITED with the same organisation: still waiting', () => {
    expect(seatOutcome({ status: 'INVITED', organizationId: ORG }, ORG)).toBeNull();
  });
  it('CONFIRMED is an acceptance, DECLINED a refusal', () => {
    expect(seatOutcome({ status: 'CONFIRMED', organizationId: ORG }, ORG)).toBe('ACCEPTED');
    expect(seatOutcome({ status: 'DECLINED', organizationId: ORG }, ORG)).toBe('DECLINED');
  });
  it('another organisation on the seat, or no seat, supersedes the invitation', () => {
    expect(seatOutcome({ status: 'INVITED', organizationId: 'pic-2' }, ORG)).toBe('SUPERSEDED');
    expect(seatOutcome({ status: 'CONFIRMED', organizationId: 'pic-2' }, ORG)).toBe('SUPERSEDED');
    expect(seatOutcome({ status: 'OPEN', organizationId: ORG }, ORG)).toBe('SUPERSEDED');
    expect(seatOutcome(null, ORG)).toBe('SUPERSEDED');
  });
});

describe('planOutreachSeries — what a run does with one series', () => {
  const pendingIds = ['s1', 's5', 's10', 's14'];

  it('a due step becomes a draft while automatic sending is off', () => {
    expect(planOutreachSeries({ due: [{ id: 's1', day: 1 }], pendingIds, outcome: null, autoSend: false })).toEqual([
      { id: 's1', action: 'draft' },
    ]);
  });

  it('flag off: no step of any kind is sent', () => {
    const due = [
      { id: 's1', day: 1 },
      { id: 's5', day: 5 },
      { id: 's10', day: 10 },
    ];
    for (let n = 1; n <= due.length; n++) {
      const plan = planOutreachSeries({ due: due.slice(0, n), pendingIds, outcome: null, autoSend: false });
      expect(plan.some((p) => p.action === 'send')).toBe(false);
    }
  });

  it('flag on: the due step is sent', () => {
    expect(planOutreachSeries({ due: [{ id: 's5', day: 5 }], pendingIds, outcome: null, autoSend: true })).toEqual([
      { id: 's5', action: 'send' },
    ]);
  });

  it('an answer cancels every pending step of the series, due or not', () => {
    for (const outcome of ['ACCEPTED', 'DECLINED', 'SUPERSEDED'] as const) {
      const plan = planOutreachSeries({ due: [{ id: 's5', day: 5 }], pendingIds: ['s5', 's10', 's14'], outcome, autoSend: false });
      expect(plan).toEqual([
        { id: 's5', action: 'cancel', outcome },
        { id: 's10', action: 'cancel', outcome },
        { id: 's14', action: 'cancel', outcome },
      ]);
    }
  });

  it('a late run acts on the latest due reminder only: never two reminders at once', () => {
    const plan = planOutreachSeries({
      due: [
        { id: 's10', day: 10 },
        { id: 's5', day: 5 },
      ],
      pendingIds: ['s5', 's10', 's14'],
      outcome: null,
      autoSend: true,
    });
    expect(plan).toEqual([
      { id: 's5', action: 'cancel', outcome: 'MISSED' },
      { id: 's10', action: 'send' },
    ]);
    expect(plan.filter((p) => p.action === 'send' || p.action === 'draft')).toHaveLength(1);
  });

  it('day 14 closes an unanswered series as NO_RESPONSE and drops reminders still pending', () => {
    const plan = planOutreachSeries({
      due: [
        { id: 's10', day: 10 },
        { id: 's14', day: 14 },
      ],
      pendingIds: ['s10', 's14'],
      outcome: null,
      autoSend: true,
    });
    expect(plan).toEqual([
      { id: 's10', action: 'cancel', outcome: 'MISSED' },
      { id: 's14', action: 'close', outcome: 'NO_RESPONSE' },
    ]);
  });

  it('nothing due, no answer: nothing to do', () => {
    expect(planOutreachSeries({ due: [], pendingIds, outcome: null, autoSend: true })).toEqual([]);
  });
});

describe('OUTREACH_AUTO_SEND_ENABLED — off unless literally true', () => {
  it('unset, blank, false or anything else is off', () => {
    expect(outreachAutoSendEnabled({})).toBe(false);
    expect(outreachAutoSendEnabled({ OUTREACH_AUTO_SEND_ENABLED: undefined })).toBe(false);
    expect(outreachAutoSendEnabled({ OUTREACH_AUTO_SEND_ENABLED: '' })).toBe(false);
    expect(outreachAutoSendEnabled({ OUTREACH_AUTO_SEND_ENABLED: 'false' })).toBe(false);
    expect(outreachAutoSendEnabled({ OUTREACH_AUTO_SEND_ENABLED: '1' })).toBe(false);
    expect(outreachAutoSendEnabled({ OUTREACH_AUTO_SEND_ENABLED: 'TRUE' })).toBe(false);
  });
  it('only the literal `true` turns it on', () => {
    expect(outreachAutoSendEnabled({ OUTREACH_AUTO_SEND_ENABLED: 'true' })).toBe(true);
  });
  it('this checkout runs with it off (the default of .env.example)', () => {
    expect(outreachAutoSendEnabled()).toBe(false);
  });
});
