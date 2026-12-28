/**
 * NG-644 B-1 — the first K1 run after the Brussels close-hour fix must not record every call as
 * changed. Before the fix a day-only SEDIA deadline was stored as `<day>T17:00:00.000Z` (17:00 UTC).
 * After it the same call is stored as 16:00 UTC (winter) or 15:00 UTC (summer). That pair is the old
 * bug, not a change of the call, so `diffTopic` skips it. Any other change still counts.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ prisma: { tenant: { findMany: vi.fn() } }, withTenant: vi.fn() }));
vi.mock('@/lib/notifications/preferences', () => ({ dispatchNotification: vi.fn() }));
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert: vi.fn(async () => ({ status: 'recorded' })) }));

import { brusselsDeadlineToIso } from '@/lib/call-deadline-time';
import { diffTopic, planTopicChange, type TopicChangeRow, type TopicSnapshot } from '@/lib/calls/call-changes';

const BASE: TopicSnapshot = {
  title: 'Call A',
  status: 'ACTIVE',
  budgetPerProjectCents: 100,
  numProjects: 1,
  typeOfAction: 'RIA',
  isLumpSum: false,
  isTwoStage: false,
  eligibility: {},
};

/** What the sync wrote before the fix: day-only → 17:00 UTC, tagged Brussels. */
const legacy = (day: string) => [{ stage: 1, at: `${day}T17:00:00.000Z`, tz: 'Europe/Brussels' }];
/** What the sync writes after the fix. */
const fixed = (day: string) => [{ stage: 1, at: brusselsDeadlineToIso(day)!, tz: 'Europe/Brussels' }];

describe('NG-644 B-1: the old 17:00 UTC value is not a change once the close hour is Brussels', () => {
  it.each([
    ['2027-01-20', 'winter, CET: 17:00 Brussels is 16:00 UTC'],
    ['2027-06-15', 'summer, CEST: 17:00 Brussels is 15:00 UTC'],
  ])('%s (%s): old 17:00Z → fixed value is no change', (day) => {
    expect(diffTopic({ ...BASE, deadlines: legacy(day) }, { ...BASE, deadlines: fixed(day) })).toEqual([]);
  });

  it('the fixed value against itself is no change', () => {
    expect(diffTopic({ ...BASE, deadlines: fixed('2027-06-15') }, { ...BASE, deadlines: fixed('2027-06-15') })).toEqual([]);
  });

  it('a real hour change on the same day (17:00 → 12:00 Brussels) is a change', () => {
    const changes = diffTopic(
      { ...BASE, deadlines: legacy('2027-06-15') },
      { ...BASE, deadlines: [{ stage: 1, at: '2027-06-15T10:00:00.000Z', tz: 'Europe/Brussels' }] }
    );
    expect(changes.map((c) => c.field)).toEqual(['deadlines']);
  });

  it('a different day is a change', () => {
    const changes = diffTopic({ ...BASE, deadlines: legacy('2027-06-15') }, { ...BASE, deadlines: fixed('2027-06-22') });
    expect(changes.map((c) => c.field)).toEqual(['deadlines']);
  });

  it('a legacy-looking value with a non-Brussels zone is a change (the old code never wrote one)', () => {
    const changes = diffTopic(
      { ...BASE, deadlines: [{ stage: 1, at: '2027-06-15T17:00:00.000Z', tz: 'UTC' }] },
      { ...BASE, deadlines: fixed('2027-06-15') }
    );
    expect(changes.map((c) => c.field)).toEqual(['deadlines']);
  });

  it('a second stage appearing on the same day is a change', () => {
    const changes = diffTopic(
      { ...BASE, deadlines: legacy('2027-06-15') },
      { ...BASE, deadlines: [...fixed('2027-06-15'), { stage: 2, at: '2027-06-15T15:00:00.000Z', tz: 'Europe/Brussels' }] }
    );
    expect(changes.map((c) => c.field)).toEqual(['deadlines']);
  });

  it('the hour fix together with a title change records only the title', () => {
    const changes = diffTopic(
      { ...BASE, deadlines: legacy('2027-06-15') },
      { ...BASE, title: 'Call A (renamed)', deadlines: fixed('2027-06-15') }
    );
    expect(changes.map((c) => c.field)).toEqual(['title']);
  });

  it('the change record written for the hour fix plus a title change names only the title', () => {
    const existing = { id: 't-1', identifier: 'HORIZON-TEST-01', changeLog: [], ...BASE, deadlines: legacy('2027-06-15') };
    const planned = planTopicChange(
      existing as unknown as TopicChangeRow,
      { ...BASE, title: 'Call A (renamed)', deadlines: fixed('2027-06-15') },
      { actor: 'sync:k1', now: new Date('2026-12-28T02:00:00Z') }
    );
    expect(planned.entry?.fields.map((f) => f.field)).toEqual(['title']);
    expect(planned.event?.fields).toEqual(['title']);
  });

  it('the hour fix alone writes no change record at all', () => {
    const existing = { id: 't-2', identifier: 'HORIZON-TEST-02', changeLog: [], ...BASE, deadlines: legacy('2027-01-20') };
    const planned = planTopicChange(
      existing as unknown as TopicChangeRow,
      { ...BASE, deadlines: fixed('2027-01-20') },
      { actor: 'sync:k1', now: new Date('2026-12-28T02:00:00Z') }
    );
    expect(planned).toEqual({ entry: null, event: null });
  });
});
