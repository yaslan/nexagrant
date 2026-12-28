import { describe, expect, it, vi } from 'vitest';

// The adapter imports the logger and alerts; keep the DB out of this unit test.
vi.mock('../src/lib/db', () => ({ prisma: { systemAlert: { create: vi.fn() } } }));

import { SediaAdapter } from '../src/lib/adapters/sedia';
import { dedupeDeadlineStages } from '../src/lib/call-deadline-stages';

const NOW = new Date('2026-12-07T12:00:00Z');
const DATE = '2027-09-23';

/** A SEDIA search hit whose budget overview repeats one date for 24 action rows. */
function repeatedDateItem(deadlineModel: string, dates: string[], actionCount = 24) {
  const actions = Array.from({ length: actionCount }, () => ({
    deadlineModel,
    deadlineDates: dates,
    budgetYearMap: { '2027': '5000000' },
  }));
  return {
    metadata: {
      identifier: ['HORIZON-CL2-2027-01-HERITAGE-03'],
      title: ['Heritage topic'],
      status: ['31094502'],
      frameworkProgramme: ['43108390'],
      deadlineModel: [deadlineModel],
      budgetOverview: [JSON.stringify({ budgetTopicActionMap: { '112956': actions } })],
    },
  };
}

describe('SediaAdapter.normalizeResult — deadline stages', () => {
  const adapter = new SediaAdapter();

  it('one date repeated across 24 actions yields one "Son başvuru" stage, not 24', () => {
    const topic = adapter.normalizeResult(repeatedDateItem('single-stage', [DATE]), NOW);
    // 17:00 Brussels on 23 Sept 2027 is CEST, so 15:00 UTC (NG-644: was 17:00 UTC).
    expect(topic.deadlines).toEqual([
      { stage: 1, at: '2027-09-23T15:00:00.000Z', tz: 'Europe/Brussels' },
    ]);
    expect(topic.nextDeadlineAt).toBe('2027-09-23T15:00:00.000Z');
  });

  it('two-stage label comes from deadlineModel, not from the number of rows (single model stays single)', () => {
    const topic = adapter.normalizeResult(repeatedDateItem('single-stage', [DATE]), NOW);
    expect(topic.isTwoStage).toBe(false);
  });

  it('a two-stage deadlineModel with two distinct dates keeps two stages and the label', () => {
    const second = '2027-11-04';
    const topic = adapter.normalizeResult(repeatedDateItem('two-stage', [DATE, second], 3), NOW);
    expect(topic.isTwoStage).toBe(true);
    expect(topic.deadlines.map((d) => d.stage)).toEqual([1, 2]);
    // 23 Sept is CEST (15:00 UTC); 4 Nov is CET after the clocks went back (16:00 UTC) (NG-644).
    expect(topic.deadlines[0]?.at).toBe('2027-09-23T15:00:00.000Z');
    expect(topic.deadlines[1]?.at).toBe('2027-11-04T16:00:00.000Z');
  });

  it('a multi-date list without a two-stage model does not force the label', () => {
    const topic = adapter.normalizeResult(
      repeatedDateItem('single-stage', [DATE, '2027-11-04'], 2),
      NOW
    );
    expect(topic.isTwoStage).toBe(false);
    expect(topic.deadlines).toHaveLength(2);
  });
});

describe('dedupeDeadlineStages', () => {
  it('drops repeated instants, keeps the first record and renumbers in time order', () => {
    const out = dedupeDeadlineStages([
      { stage: 1, at: '2027-11-04T17:00:00.000Z', tz: 'Europe/Brussels' },
      { stage: 2, at: '2027-09-23T17:00:00.000Z', tz: 'Europe/Brussels' },
      { stage: 3, at: '2027-09-23T17:00:00.000Z', tz: 'Europe/Brussels' },
    ]);
    expect(out).toEqual([
      { stage: 1, at: '2027-09-23T17:00:00.000Z', tz: 'Europe/Brussels' },
      { stage: 2, at: '2027-11-04T17:00:00.000Z', tz: 'Europe/Brussels' },
    ]);
  });

  it('returns an empty list for no input and drops unparseable dates', () => {
    expect(dedupeDeadlineStages([])).toEqual([]);
    expect(dedupeDeadlineStages([{ at: 'not-a-date', tz: 'Europe/Brussels' }])).toEqual([]);
  });
});
