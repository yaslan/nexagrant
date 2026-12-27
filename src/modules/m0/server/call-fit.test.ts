import { describe, expect, it } from 'vitest';
import type { RuleCallV2 } from '@/lib/scoring/call-rule-score-v2';
import { callSummaryEnabled } from '@/lib/calls/call-summary-gate';
import {
  pageOf,
  parsePaging,
  profileGate,
  scoreOpenCalls,
  unknownKeywords,
} from '@/modules/m0/server/call-fit';
import { deadlineAtsOf, eligibleCountriesOf } from '@/modules/m0/server/call-fit-data';

const NOW = '2026-12-27T17:56:00.000Z';

const tenant = {
  country: 'TR',
  orgType: 'SME',
  keywords: ['turizm'],
  trlRange: [4, 7],
};

const profile = {
  country: 'TR',
  orgType: 'SME',
  trlRange: [4, 7] as const,
  keywords: ['turizm'],
};

const call = (over: Partial<RuleCallV2> & Pick<RuleCallV2, 'identifier' | 'title'>): RuleCallV2 => ({
  keywords: [],
  description: null,
  callTitle: null,
  eligibleCountries: ['TR'],
  eligibleApplicantTypes: [],
  trl: 5,
  deadlineAts: ['2027-09-01T17:00:00.000Z'],
  ...over,
});

describe('profileGate', () => {
  it('no TenantProfile row → profile_empty', () => {
    expect(profileGate(null)).toEqual({ ok: false, status: 'profile_empty' });
  });

  it('no keyword → profile_empty (blank keywords do not count)', () => {
    expect(profileGate({ ...tenant, keywords: ['  ', ''] })).toEqual({ ok: false, status: 'profile_empty' });
  });

  it('missing country and an undeclared TRL range → profile_incomplete with both fields', () => {
    expect(profileGate({ ...tenant, country: null, trlRange: [] })).toEqual({
      ok: false,
      status: 'profile_incomplete',
      missing: ['country', 'trlRange'],
    });
  });

  it('an empty TRL range is not a default: never scored as the user declaration', () => {
    const gate = profileGate({ ...tenant, trlRange: [] });
    expect(gate.ok).toBe(false);
  });

  it('inverted TRL range is incomplete, not scored', () => {
    expect(profileGate({ ...tenant, trlRange: [7, 4] })).toEqual({
      ok: false,
      status: 'profile_incomplete',
      missing: ['trlRange'],
    });
  });

  it('complete profile → ok with the TRL range as [min, max]', () => {
    expect(profileGate(tenant)).toEqual({
      ok: true,
      profile: { country: 'TR', orgType: 'SME', trlRange: [4, 7], keywords: ['turizm'] },
    });
  });
});

describe('unknownKeywords', () => {
  it('returns each keyword with no glossary entry, once, in the tenant order', () => {
    expect(unknownKeywords(['turizm', 'zeytinyağı', 'Zeytinyağı', 'kooperatif', 'turizm'])).toEqual([
      'zeytinyağı',
      'kooperatif',
    ]);
  });
});

describe('scoreOpenCalls', () => {
  const calls = [
    call({ identifier: 'MATCH-TR', title: 'Sustainable tourism pathways' }),
    call({ identifier: 'BLOCK-DE', title: 'Tourism in Germany', eligibleCountries: ['DE'] }),
    call({ identifier: 'TRL-UNKNOWN', title: 'Tourism and heritage', trl: null }),
    call({ identifier: 'NO-HIT', title: 'Energy storage systems' }),
  ];

  it('gives each call exactly one status, in priority order', () => {
    const { items } = scoreOpenCalls(profile, calls, NOW);
    const byId = Object.fromEntries(items.map((i) => [i.identifier, i]));
    expect(byId['MATCH-TR']?.status).toBe('scored');
    expect(byId['BLOCK-DE']?.status).toBe('country_not_eligible');
    expect(byId['TRL-UNKNOWN']?.status).toBe('call_trl_unknown');
    expect(byId['TRL-UNKNOWN']?.missingInfo).toContain('call.trl');
  });

  it('puts recommendations first; blocked, unknown and no-hit calls are never recommendations', () => {
    const { items, recommendedCount } = scoreOpenCalls(profile, calls, NOW);
    expect(items.map((i) => i.identifier)[0]).toBe('MATCH-TR');
    expect(recommendedCount).toBe(1);
    expect(items.filter((i) => i.identifier !== 'MATCH-TR').every((i) => !i.recommended)).toBe(true);
  });

  it('NG-634: a scored call whose score is below 50 is not recommended, even when it has a topic hit', () => {
    // Country unknown, TRL known but outside the range (0 points), one title keyword (20 of 40):
    // known weight 60, earned 20, score 33. Confident (60 >= 50) but under the threshold.
    const weak = call({
      identifier: 'WEAK-33',
      title: 'Yeni yol projeleri',
      description: 'Turizm alanında',
      eligibleCountries: null,
      trl: 1,
    });
    const { items } = scoreOpenCalls({ ...profile, keywords: ['turizm', 'seyahat'] }, [weak], NOW);
    expect(items[0]?.status).toBe('scored');
    expect(items[0]?.score).toBeLessThan(50);
    expect(items[0]?.recommended).toBe(false);
  });

  it('NG-634: a scored call with a topic hit and score 100 is recommended', () => {
    const { items } = scoreOpenCalls({ ...profile, keywords: ['turizm', 'seyahat'] }, [
      call({ identifier: 'FULL-100', title: 'Turizm ve seyahat yolları', eligibleCountries: null, trl: 5 }),
    ], NOW);
    expect(items[0]?.status).toBe('scored');
    expect(items[0]?.score).toBe(100);
    expect(items[0]?.recommended).toBe(true);
  });

  it('a call with no keyword hit is not recommended even when country and TRL fit', () => {
    const { items } = scoreOpenCalls(profile, [call({ identifier: 'NO-HIT', title: 'Energy storage' })], NOW);
    expect(items[0]?.recommended).toBe(false);
    expect(items[0]?.score).not.toBeNull();
  });

  it('keeps counted and unknown criteria in separate fields', () => {
    const { items } = scoreOpenCalls(profile, [calls[0]!], NOW);
    const item = items[0]!;
    expect(item.countedCriteria).toEqual(expect.arrayContaining(['country', 'trl', 'topic']));
    expect(item.unknownCriteria).toEqual(['applicantType']);
    expect(item.countedCriteria).not.toContain('applicantType');
  });

  it('deadline is the nearest upcoming one, with its timezone', () => {
    const { items } = scoreOpenCalls(profile, [calls[0]!], NOW);
    expect(items[0]?.deadline).toBe('2027-09-01T17:00:00.000Z');
    expect(items[0]?.deadlineTz).toBe('Europe/Brussels');
  });

  it('empty input → no items and no recommendations (the route answers 200 with openCalls 0)', () => {
    expect(scoreOpenCalls(profile, [], NOW)).toEqual({ items: [], recommendedCount: 0 });
  });
});

describe('pageOf / parsePaging', () => {
  it('slices a 1-based page and reports totals', () => {
    const page = pageOf([1, 2, 3, 4, 5], 2, 2);
    expect(page).toEqual({ page: 2, pageSize: 2, total: 5, totalPages: 3, items: [3, 4] });
  });

  it('an out-of-range page is empty, not an error', () => {
    expect(pageOf([1, 2], 9, 2).items).toEqual([]);
  });

  it('accepts plain positive integers only', () => {
    expect(parsePaging('2', '10')).toEqual({ ok: true, page: 2, pageSize: 10 });
    expect(parsePaging(null, null)).toEqual({ ok: true, page: 1, pageSize: 20 });
    for (const bad of [' 2', '2.0', '1e1', '0x2', '0', '-1']) {
      expect(parsePaging(bad, null)).toEqual({ ok: false, field: 'page' });
    }
    expect(parsePaging(null, '51')).toEqual({ ok: false, field: 'pageSize' });
  });
});

describe('shape helpers (Json columns)', () => {
  it('eligibleCountriesOf reads only a non-empty string list', () => {
    expect(eligibleCountriesOf({ eligibleCountries: ['TR', 3, ''] })).toEqual(['TR']);
    expect(eligibleCountriesOf({ eligibleCountries: [] })).toBeNull();
    expect(eligibleCountriesOf('junk')).toBeNull();
    expect(eligibleCountriesOf(null)).toBeNull();
  });

  it('deadlineAtsOf reads each entry.at and ignores the rest', () => {
    expect(deadlineAtsOf([{ stage: 1, at: NOW }, { stage: 2 }, 'x'])).toEqual([NOW]);
    expect(deadlineAtsOf({})).toEqual([]);
  });
});

describe('AI call summary gate (M0:call-summary)', () => {
  it('is off while the price is pending the owner approval', () => {
    expect(callSummaryEnabled()).toBe(false);
  });
});
