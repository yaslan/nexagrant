import { describe, expect, it } from 'vitest';
import type { RuleProfile } from '@/lib/scoring/call-rule-score';
import {
  nearestUpcomingDeadline,
  rankRuleScoresV2,
  type RuleCallV2,
  type RuleScoreV2,
  scoreCallForProfileV2,
  topicPointsV2,
} from '@/lib/scoring/call-rule-score-v2';

const NOW = '2026-12-27T17:56:00.000Z';

const profile: RuleProfile = {
  country: null,
  orgType: null,
  trlRange: null,
  keywords: ['yapay zeka', 'biyomedikal'],
};

const call = (over: Partial<RuleCallV2> & Pick<RuleCallV2, 'identifier' | 'title'>): RuleCallV2 => ({
  keywords: [],
  description: null,
  callTitle: null,
  eligibleCountries: null,
  eligibleApplicantTypes: [],
  trl: null,
  ...over,
});

describe('topicPointsV2', () => {
  it.each([
    [0, 0, 0],
    [1, 0, 20],
    [2, 0, 40],
    [0, 1, 7],
    [0, 3, 20],
    [1, 3, 40],
    [0, 2, 13],
    [3, 0, 40],
  ])('title=%i body=%i gives %i points', (title, body, points) => {
    expect(topicPointsV2(title, body)).toBe(points);
  });
});

describe('scoreCallForProfileV2', () => {
  it('scores a title hit above the same keyword found only in the description', () => {
    const inTitle = scoreCallForProfileV2(profile, call({ identifier: 'A', title: 'Yapay zeka sistemleri' }), NOW);
    const inBody = scoreCallForProfileV2(
      profile,
      call({ identifier: 'B', title: 'Genel çağrı', description: 'Yapay zeka alanında çalışmalar.' }),
      NOW,
    );
    expect(inTitle.titleHits).toEqual(['yapay zeka']);
    expect(inBody.titleHits).toEqual([]);
    expect(inBody.bodyHits).toEqual(['yapay zeka']);
    expect(inTitle.score!).toBeGreaterThan(inBody.score!);
  });

  it('matches a glossary term in the title', () => {
    const score = scoreCallForProfileV2(
      profile,
      call({ identifier: 'G', title: 'Artificial intelligence for health' }),
      NOW,
      { glossary: { 'yapay zeka': ['artificial intelligence'] } },
    );
    expect(score.titleHits).toEqual(['yapay zeka']);
  });

  it('matches only at the start of a word, as v1 does', () => {
    const cityProfile: RuleProfile = { ...profile, keywords: ['city'] };
    const inside = scoreCallForProfileV2(cityProfile, call({ identifier: 'W', title: 'Capacity building' }), NOW);
    const start = scoreCallForProfileV2(cityProfile, call({ identifier: 'S', title: 'City networks' }), NOW);
    expect(inside.titleHits).toEqual([]);
    expect(start.titleHits).toEqual(['city']);
  });

  it('leaves country, applicant type and TRL out when they are unknown', () => {
    const score = scoreCallForProfileV2(profile, call({ identifier: 'K', title: 'Yapay zeka' }), NOW);
    expect(score.knownWeight).toBe(40);
    expect(score.confident).toBe(false);
    expect(score.score).toBe(50);
  });

  it('keeps the blocked flag from the other criteria', () => {
    const scoped = { ...profile, country: 'TR' };
    const score = scoreCallForProfileV2(
      scoped,
      call({ identifier: 'X', title: 'Yapay zeka', eligibleCountries: ['DE'] }),
      NOW,
    );
    expect(score.blocked).toBe(true);
    expect(score.blockReasons).toEqual(['ULKE_UYGUN_DEGIL']);
  });
});

describe('rankRuleScoresV2', () => {
  it('breaks a score tie by title hits, then by nearest upcoming deadline, then identifier', () => {
    // Same score: both have one title hit and no other known criterion, so the tie-break decides.
    const late = scoreCallForProfileV2(
      profile,
      call({ identifier: 'LATE', title: 'Yapay zeka', }),
      NOW,
    );
    const early = scoreCallForProfileV2(
      profile,
      call({ identifier: 'EARLY', title: 'Yapay zeka' }),
      NOW,
    );
    const withDeadline = (s: RuleScoreV2, at: string | null): RuleScoreV2 => ({ ...s, nearestUpcoming: at });
    const ranked = rankRuleScoresV2([
      withDeadline(late, '2027-09-01T00:00:00.000Z'),
      withDeadline(early, '2027-03-01T00:00:00.000Z'),
    ]);
    expect(ranked.map((s) => s.identifier)).toEqual(['EARLY', 'LATE']);

    // A call with no upcoming deadline ranks after one that has one.
    const ranked2 = rankRuleScoresV2([withDeadline(late, null), withDeadline(early, '2027-03-01T00:00:00.000Z')]);
    expect(ranked2.map((s) => s.identifier)).toEqual(['EARLY', 'LATE']);
  });

  it('puts a blocked call after an unblocked one whatever the score', () => {
    const scoped = { ...profile, country: 'TR' };
    const blocked = scoreCallForProfileV2(
      scoped,
      call({ identifier: 'BLK', title: 'Yapay zeka biyomedikal', eligibleCountries: ['DE'] }),
      NOW,
    );
    const free = scoreCallForProfileV2(scoped, call({ identifier: 'FREE', title: 'Yapay zeka' }), NOW);
    expect(rankRuleScoresV2([blocked, free]).map((s) => s.identifier)).toEqual(['FREE', 'BLK']);
  });
});

describe('nearestUpcomingDeadline', () => {
  it('returns the earliest deadline at or after now, or null', () => {
    expect(nearestUpcomingDeadline(['2026-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z'], NOW)).toBe(
      '2027-02-01T00:00:00.000Z',
    );
    expect(nearestUpcomingDeadline(['2026-01-01T00:00:00.000Z'], NOW)).toBeNull();
    expect(nearestUpcomingDeadline(undefined, NOW)).toBeNull();
  });
});
