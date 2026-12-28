import { describe, expect, it } from 'vitest';
import type { CriterionResult } from '@/lib/scoring/call-rule-score';
import type { RuleCallV2 } from '@/lib/scoring/call-rule-score-v2';
import { callSummaryEnabled } from '@/lib/calls/call-summary-gate';
import {
  type CallFitCall,
  listItemOf,
  missingInfoOf,
  pageOf,
  parsePaging,
  profileGate,
  scoreOpenCalls,
  unknownKeywords,
} from '@/modules/m0/server/call-fit';
import { deadlineAtsOf, eligibilityOf, eligibleCountriesOf } from '@/modules/m0/server/call-fit-data';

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

const call = (over: Partial<CallFitCall> & Pick<RuleCallV2, 'identifier' | 'title'>): CallFitCall => ({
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

  it('puts recommendations first; blocked and no-hit calls are never recommendations', () => {
    const { items, recommendedCount } = scoreOpenCalls(profile, calls, NOW);
    expect(items.slice(0, 2).map((i) => i.identifier).sort()).toEqual(['MATCH-TR', 'TRL-UNKNOWN']);
    expect(recommendedCount).toBe(2);
    expect(items.slice(2).every((i) => !i.recommended)).toBe(true);
  });

  it('NG-634: a call with an unknown TRL is recommended on its topic, and the answer says the TRL is unknown', () => {
    // The SEDIA shape: no TRL, no country list, no applicant type. Only the topic can be scored.
    const sedia = call({ identifier: 'SEDIA', title: 'Tourism and heritage', eligibleCountries: null, trl: null });
    const { items, recommendedCount } = scoreOpenCalls(profile, [sedia], NOW);
    expect(recommendedCount).toBe(1);
    expect(items[0]).toMatchObject({ recommended: true, status: 'call_trl_unknown' });
    expect(items[0]?.missingInfo).toContain('call.trl');
    expect(items[0]?.unknownCriteria).toEqual(expect.arrayContaining(['trl', 'country', 'applicantType']));
    expect(items[0]?.countedCriteria).toEqual(['topic']);
  });

  it('NG-634: an unknown TRL does not lift a blocked, a no-hit or a weak call into the recommendations', () => {
    const { items } = scoreOpenCalls({ ...profile, keywords: ['turizm', 'enerji', 'balık'] }, [
      call({ identifier: 'BLOCKED', title: 'Tourism in Germany', eligibleCountries: ['DE'], trl: null }),
      call({ identifier: 'NO-HIT', title: 'Quantum sensing', trl: null }),
      call({ identifier: 'WEAK', title: 'Yeni yollar', description: 'Turizm', eligibleCountries: null, trl: null }),
    ], NOW);
    const byId = Object.fromEntries(items.map((i) => [i.identifier, i]));
    expect(byId['BLOCKED']).toMatchObject({ recommended: false, status: 'country_not_eligible' });
    expect(byId['NO-HIT']).toMatchObject({ recommended: false, status: 'call_trl_unknown' });
    expect(byId['WEAK']?.bodyHits.length).toBeGreaterThan(0);
    expect(byId['WEAK']?.score).toBeLessThan(50);
    expect(byId['WEAK']?.recommended).toBe(false);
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

  it('NG-634 B-1: a topic-matching call the tenant country is excluded from scores 50+ and is never recommended', () => {
    // Country blocked: known 25+40+20 = 85, earned 40+20 = 60, score 71. Over the threshold, still blocked.
    const { items, recommendedCount } = scoreOpenCalls({ ...profile, keywords: ['turizm', 'seyahat'] }, [
      call({ identifier: 'COUNTRY-BLOCK', title: 'Turizm ve seyahat yolları', eligibleCountries: ['DE'], trl: 5 }),
    ], NOW);
    expect(items[0]?.status).toBe('country_not_eligible');
    expect(items[0]?.score).toBeGreaterThanOrEqual(50);
    expect(items[0]?.recommended).toBe(false);
    expect(recommendedCount).toBe(0);
  });

  it('NG-634 B-1: a topic-matching call the tenant applicant type is not named in scores 50+ and is never recommended', () => {
    // Applicant type blocked: known 25+15+40+20 = 100, earned 25+40+20 = 85, score 85. Over the threshold, still blocked.
    const { items, recommendedCount } = scoreOpenCalls({ ...profile, keywords: ['turizm', 'seyahat'] }, [
      call({
        identifier: 'TYPE-BLOCK',
        title: 'Turizm ve seyahat yolları',
        eligibleCountries: ['TR'],
        eligibleApplicantTypes: ['UNIVERSITY'],
        trl: 5,
      }),
    ], NOW);
    expect(items[0]?.status).toBe('applicant_type_not_eligible');
    expect(items[0]?.score).toBeGreaterThanOrEqual(50);
    expect(items[0]?.recommended).toBe(false);
    expect(recommendedCount).toBe(0);
  });

  it('NG-634 Ö-1: a topic-matching scored call with a score of 40-49 is listed but not recommended', () => {
    // Country and applicant type unknown; TRL 5 inside [4,7] (20 of 20); one keyword in the body only (7 of 40).
    // Known 40 + 20 = 60, earned 7 + 20 = 27: score 45.
    const { items } = scoreOpenCalls(profile, [
      call({ identifier: 'MID-45', title: 'Yeni yollar', description: 'Turizm alanında', eligibleCountries: null, trl: 5 }),
    ], NOW);
    expect(items[0]?.status).toBe('scored');
    expect(items[0]?.score).toBe(45);
    expect(items[0]?.recommended).toBe(false);
  });

  it('NG-634 O-1: a call excluding the tenant country by countriesExcluded is blocked, not recommended', () => {
    const { items } = scoreOpenCalls({ ...profile, keywords: ['turizm', 'seyahat'] }, [
      call({
        identifier: 'EXCL-TR',
        title: 'Turizm ve seyahat yolları',
        eligibleCountries: null,
        trl: 5,
        eligibility: { countriesExcluded: ['TR'], restricted: null },
      }),
    ], NOW);
    expect(items[0]?.status).toBe('country_not_eligible');
    expect(items[0]?.recommended).toBe(false);
    expect(items[0]?.criteria.find((c) => c.criterion === 'country')).toMatchObject({ state: 'blocked', code: 'ULKE_UYGUN_DEGIL' });
  });

  it('NG-634 O-1: a call restricted to EU/EEA/CH only blocks a Turkish tenant, and admits a German one', () => {
    const restricted = call({
      identifier: 'EU-ONLY',
      title: 'Turizm ve seyahat yolları',
      eligibleCountries: null,
      trl: 5,
      eligibility: { restricted: 'EU_EEA_CH_ONLY', countriesExcluded: [] },
    });
    const tr = scoreOpenCalls({ ...profile, keywords: ['turizm', 'seyahat'] }, [restricted], NOW).items[0];
    expect(tr).toMatchObject({ status: 'country_not_eligible', recommended: false });
    const de = scoreOpenCalls({ ...profile, country: 'DE', keywords: ['turizm', 'seyahat'] }, [restricted], NOW).items[0];
    expect(de).toMatchObject({ status: 'scored', recommended: true, score: 100 });
    expect(de?.countedCriteria).toContain('country');
  });

  it('NG-634 B-3: an unrecognised restriction label with no country list stays unknown for a tenant not on the exclusion list', () => {
    const { items } = scoreOpenCalls({ ...profile, country: 'DE', keywords: ['turizm', 'seyahat'] }, [
      call({
        identifier: 'RESTRICTED-TR-NO-LIST',
        title: 'Turizm ve seyahat yolları',
        eligibleCountries: null,
        trl: 5,
        eligibility: { restricted: 'TR', countriesExcluded: [] },
      }),
    ], NOW);
    expect(items[0]?.criteria.find((c) => c.criterion === 'country')).toMatchObject({ state: 'unknown' });
    expect(items[0]?.unknownCriteria).toContain('country');
    expect(items[0]?.countedCriteria).not.toContain('country');
  });

  it('NG-634 B-4: an explicit country list plus an exclusion list blocks a tenant the list does not name', () => {
    const { items } = scoreOpenCalls({ ...profile, keywords: ['turizm', 'seyahat'] }, [
      call({
        identifier: 'LIST-DE-EXCL-RU',
        title: 'Turizm ve seyahat yolları',
        eligibleCountries: ['DE'],
        trl: 5,
        eligibility: { restricted: null, countriesExcluded: ['RU'] },
      }),
    ], NOW);
    expect(items[0]?.status).toBe('country_not_eligible');
    expect(items[0]?.recommended).toBe(false);
    expect(items[0]?.criteria.find((c) => c.criterion === 'country')).toMatchObject({ state: 'blocked', code: 'ULKE_UYGUN_DEGIL' });
  });

  it('NG-634 O-1: no country information is unknown, never a block', () => {
    const { items } = scoreOpenCalls({ ...profile, keywords: ['turizm', 'seyahat'] }, [
      call({
        identifier: 'NO-COUNTRY-INFO',
        title: 'Turizm ve seyahat yolları',
        eligibleCountries: null,
        trl: 5,
        eligibility: { restricted: null, countriesExcluded: [] },
      }),
    ], NOW);
    expect(items[0]?.status).toBe('scored');
    expect(items[0]?.unknownCriteria).toContain('country');
    expect(items[0]?.recommended).toBe(true);
  });

  it('NG-634 O-2: the deadline keeps the timezone of its own row (TÜBİTAK Istanbul, SEDIA Brussels)', () => {
    const { items } = scoreOpenCalls(profile, [
      call({
        identifier: 'TR-DEADLINE',
        title: 'Tourism call',
        deadlineAts: ['2027-09-01T17:00:00.000Z'],
        deadlines: [{ at: '2027-09-01T17:00:00.000Z', tz: 'Europe/Istanbul' }],
      }),
      call({
        identifier: 'SEDIA-DEADLINE',
        title: 'Tourism call',
        deadlineAts: ['2027-09-01T17:00:00.000Z'],
        deadlines: [{ at: '2027-09-01T17:00:00.000Z', tz: 'Europe/Brussels' }],
      }),
    ], NOW);
    const byId = Object.fromEntries(items.map((i) => [i.identifier, i]));
    expect(byId['TR-DEADLINE']?.deadlineTz).toBe('Europe/Istanbul');
    expect(byId['SEDIA-DEADLINE']?.deadlineTz).toBe('Europe/Brussels');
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

describe('listItemOf (NG-629: what a call not opened this month may show)', () => {
  const [item] = scoreOpenCalls(profile, [call({ identifier: 'T-1', title: 'Sustainable tourism', trl: null })], NOW).items;

  it('open: every field, marked unlocked', () => {
    expect(listItemOf(item!, true)).toEqual({ ...item, locked: false });
  });

  it('locked: identity, deadline, recommendation and the missing information only', () => {
    expect(listItemOf(item!, false)).toEqual({
      identifier: 'T-1',
      title: 'Sustainable tourism',
      recommended: true,
      deadline: item!.deadline,
      deadlineTz: item!.deadlineTz,
      missingInfo: ['call.eligibleApplicantTypes', 'call.trl'],
      locked: true,
    });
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

  // NG-648 D-1: the live walk runs at pageSize 50 and may never reach a page boundary, so the boundary is
  // pinned here, without a database: walking pages 1..4 of 20 rows at pageSize 5 must give every row once.
  it('walking pages 1..4 of 20 rows at pageSize 5 gives every row once, in order', () => {
    const all = Array.from({ length: 20 }, (_, i) => `T-${String(i).padStart(2, '0')}`);
    expect(all.length).toBeGreaterThanOrEqual(20);
    const walked: string[] = [];
    for (let p = 1; p <= 4; p++) {
      const page = pageOf(all, p, 5);
      expect(page.items).toHaveLength(5);
      walked.push(...page.items);
    }
    expect(walked).toEqual(all);
    expect(new Set(walked).size).toBe(20);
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

  it('deadlineAtsOf keeps each entry.at with the tz of its own row, and ignores the rest', () => {
    expect(
      deadlineAtsOf([
        { stage: 1, at: NOW, tz: 'Europe/Istanbul' },
        { stage: 2, at: NOW, tz: 'Europe/Brussels' },
        { stage: 3 },
        'x',
      ]),
    ).toEqual([
      { at: NOW, tz: 'Europe/Istanbul' },
      { at: NOW, tz: 'Europe/Brussels' },
    ]);
    expect(deadlineAtsOf({})).toEqual([]);
  });

  it('eligibilityOf reads countriesExcluded and restricted; nothing recorded is null', () => {
    expect(eligibilityOf({ countriesExcluded: ['TR', 4, ''], restricted: 'EU_EEA_CH_ONLY' })).toEqual({
      countriesExcluded: ['TR'],
      restricted: 'EU_EEA_CH_ONLY',
    });
    expect(eligibilityOf({ eligibleCountries: ['TR'] })).toBeNull();
    expect(eligibilityOf(null)).toBeNull();
  });
});

describe('AI call summary gate (M0:call-summary)', () => {
  it('is off while the price is pending the owner approval', () => {
    expect(callSummaryEnabled()).toBe(false);
  });
});

describe('missingInfo dictionary (NG-648 item 5, FE contract)', () => {
  it('maps every unknown-criterion code to one dotted name', () => {
    expect({
      PROFIL_ULKE_YOK: missingInfoOf('PROFIL_ULKE_YOK'),
      KISIT_KAYDI_YOK: missingInfoOf('KISIT_KAYDI_YOK'),
      KAYIT_YOK: missingInfoOf('KAYIT_YOK'),
      PROFIL_KURUM_YOK: missingInfoOf('PROFIL_KURUM_YOK'),
      PROFIL_TRL_YOK: missingInfoOf('PROFIL_TRL_YOK'),
      TRL_BILINMIYOR: missingInfoOf('TRL_BILINMIYOR'),
      PROFIL_ANAHTAR_YOK: missingInfoOf('PROFIL_ANAHTAR_YOK'),
    }).toEqual({
      PROFIL_ULKE_YOK: 'profile.country',
      KISIT_KAYDI_YOK: 'call.eligibleCountries',
      KAYIT_YOK: 'call.eligibleApplicantTypes',
      PROFIL_KURUM_YOK: 'profile.orgType',
      PROFIL_TRL_YOK: 'profile.trlRange',
      TRL_BILINMIYOR: 'call.trl',
      PROFIL_ANAHTAR_YOK: 'profile.keywords',
    });
  });

  it('refuses a code outside the table instead of passing it through raw', () => {
    // NG-654: the parameter is UnknownCriterionCode, so this literal is a compile error. The run-time guard is
    // still checked here with the value an untyped source (e.g. JSON) could pass in.
    // @ts-expect-error NOT_A_CODE is not an UnknownCriterionCode (negative type test)
    expect(() => missingInfoOf('NOT_A_CODE')).toThrow(/no missingInfo entry/);
  });

  it('does not let a known-criterion code into an unknown result (NG-654 negative type test)', () => {
    // @ts-expect-error ULKE_UYGUN is a scored code, not an UnknownCriterionCode (negative type test)
    const bad: CriterionResult = {
      criterion: 'country',
      state: 'unknown',
      points: 0,
      max: 25,
      code: 'ULKE_UYGUN',
    };
    expect(bad.state).toBe('unknown');
  });
});

describe('empty keyword profile (NG-654 B-1 regression)', () => {
  it('does not throw; topic is unknown with PROFIL_ANAHTAR_YOK and missingInfo lists profile.keywords', () => {
    const noKeywords = { ...profile, keywords: [] };
    const { items } = scoreOpenCalls(noKeywords, [call({ identifier: 'EMPTY-KW', title: 'Sustainable tourism' })], NOW);
    expect(items[0]?.missingInfo).toContain('profile.keywords');
    expect(items[0]?.criteria.find((c) => c.criterion === 'topic')).toMatchObject({
      state: 'unknown',
      code: 'PROFIL_ANAHTAR_YOK',
      points: 0,
    });
  });
});
