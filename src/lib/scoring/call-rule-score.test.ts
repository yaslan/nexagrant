import { describe, expect, it } from 'vitest';
import {
  CONFIDENT_WEIGHT,
  compareRuleScores,
  foldTerm,
  normalizeKeywordList,
  type RuleCall,
  type RuleProfile,
  rankRuleScores,
  RULE_WEIGHTS,
  scoreCallForProfile,
} from './call-rule-score';

const PROFILE: RuleProfile = {
  country: 'TR',
  orgType: 'UNIVERSITY',
  trlRange: [3, 6],
  keywords: ['artificial intelligence', 'health'],
};

function call(over: Partial<RuleCall> = {}): RuleCall {
  return {
    identifier: 'CALL-1',
    title: 'Something unrelated',
    callTitle: null,
    keywords: [],
    description: null,
    eligibleCountries: null,
    eligibleApplicantTypes: [],
    trl: null,
    ...over,
  };
}

const criterion = (r: ReturnType<typeof scoreCallForProfile>, name: string) =>
  r.criteria.find((c) => c.criterion === name)!;

describe('weights', () => {
  it('add up to 100', () => {
    expect(Object.values(RULE_WEIGHTS).reduce((a, b) => a + b, 0)).toBe(100);
  });
});

describe('country rule', () => {
  it('scores when the tenant country is listed', () => {
    const r = scoreCallForProfile(PROFILE, call({ eligibleCountries: ['TR', 'DE'] }));
    expect(criterion(r, 'country')).toMatchObject({ state: 'scored', points: 25, code: 'ULKE_UYGUN' });
  });

  it('blocks (and says why) when the call is EU/EEA/CH only and the tenant is TR', () => {
    const r = scoreCallForProfile(PROFILE, call({ eligibleCountries: ['EU', 'EEA', 'CH'] }));
    expect(criterion(r, 'country')).toMatchObject({ state: 'blocked', points: 0, code: 'ULKE_UYGUN_DEGIL' });
    expect(r.blocked).toBe(true);
    expect(r.blockReasons).toEqual(['ULKE_UYGUN_DEGIL']);
    expect(r.score).not.toBeNull(); // a blocked call is not hidden: its score stays visible
  });

  it('admits an EU member through the EU group token', () => {
    const r = scoreCallForProfile({ ...PROFILE, country: 'DE' }, call({ eligibleCountries: ['EU'] }));
    expect(criterion(r, 'country').state).toBe('scored');
  });

  it('is unknown, not zero, when no restriction is recorded', () => {
    const r = scoreCallForProfile(PROFILE, call({ eligibleCountries: [] }));
    expect(criterion(r, 'country')).toMatchObject({ state: 'unknown', code: 'KISIT_KAYDI_YOK' });
    expect(r.knownWeight).toBe(RULE_WEIGHTS.topic);
  });

  it('is unknown when the profile has no country', () => {
    const r = scoreCallForProfile({ ...PROFILE, country: null }, call({ eligibleCountries: ['EU'] }));
    expect(criterion(r, 'country')).toMatchObject({ state: 'unknown', code: 'PROFIL_ULKE_YOK' });
  });
});

describe('applicant type rule', () => {
  it('scores when the call names the tenant organisation type', () => {
    const r = scoreCallForProfile(PROFILE, call({ eligibleApplicantTypes: ['SME', 'UNIVERSITY'] }));
    expect(criterion(r, 'applicantType')).toMatchObject({ state: 'scored', points: 15 });
  });

  it('blocks when the call names other types only', () => {
    const r = scoreCallForProfile(PROFILE, call({ eligibleApplicantTypes: ['SME'] }));
    expect(criterion(r, 'applicantType')).toMatchObject({ state: 'blocked', code: 'KURUM_TURU_UYGUN_DEGIL' });
  });

  it('is unknown when the call records no applicant types (the SEDIA case today)', () => {
    const r = scoreCallForProfile(PROFILE, call());
    expect(criterion(r, 'applicantType')).toMatchObject({ state: 'unknown', code: 'KAYIT_YOK' });
  });
});

describe('TRL rule', () => {
  it('gives the full weight inside the tenant range', () => {
    const r = scoreCallForProfile(PROFILE, call({ trl: 4 }));
    expect(criterion(r, 'trl')).toMatchObject({ state: 'scored', points: 20, code: 'TRL_UYUMLU' });
  });

  it('scales by the distance outside the range (2 steps out → 15 of 20)', () => {
    const r = scoreCallForProfile(PROFILE, call({ trl: 8 }));
    expect(criterion(r, 'trl')).toMatchObject({ state: 'scored', points: 15, code: 'TRL_UYUMSUZ' });
  });

  it('is unknown when the call has no TRL, and that is not a zero', () => {
    const r = scoreCallForProfile(PROFILE, call({ trl: null }));
    expect(criterion(r, 'trl')).toMatchObject({ state: 'unknown', code: 'TRL_BILINMIYOR' });
  });

  it('is unknown when the profile has no TRL range', () => {
    const r = scoreCallForProfile({ ...PROFILE, trlRange: null }, call({ trl: 4 }));
    expect(criterion(r, 'trl')).toMatchObject({ state: 'unknown', code: 'PROFIL_TRL_YOK' });
  });
});

describe('topic rule', () => {
  it('gives 0 for no hit (known, scored zero)', () => {
    const r = scoreCallForProfile(PROFILE, call({ title: 'Ports and shipping' }));
    expect(criterion(r, 'topic')).toMatchObject({ state: 'scored', points: 0, code: 'KONU_ORTUSMUYOR' });
  });

  it('gives a third of the weight per hit, full at 3 hits', () => {
    const one = scoreCallForProfile(
      { ...PROFILE, keywords: ['solar', 'wind', 'hydrogen'] },
      call({ title: 'Solar panels for schools' }),
    );
    expect(criterion(one, 'topic').points).toBe(13);
    const three = scoreCallForProfile(
      { ...PROFILE, keywords: ['solar', 'wind', 'hydrogen'] },
      call({ title: 'Solar, wind and hydrogen storage' }),
    );
    expect(criterion(three, 'topic')).toMatchObject({ points: 40, code: 'KONU_ORTUSUYOR' });
  });

  it('matches a word start only: "city" is not in "capacity"', () => {
    const r = scoreCallForProfile({ ...PROFILE, keywords: ['city'] }, call({ title: 'Capacity building' }));
    expect(criterion(r, 'topic').points).toBe(0);
    const hit = scoreCallForProfile({ ...PROFILE, keywords: ['city'] }, call({ title: 'City networks' }));
    expect(criterion(hit, 'topic').points).toBe(13);
  });

  it('searches keywords, call title and description too', () => {
    const r = scoreCallForProfile(
      PROFILE,
      call({ title: 'Call X', keywords: ['["Artificial Intelligence","health"]'] }),
    );
    expect(r.topicHits).toEqual(['artificial intelligence', 'health']);
  });

  it('is unknown when the profile has no keywords', () => {
    const r = scoreCallForProfile({ ...PROFILE, keywords: [] }, call({ title: 'Anything' }));
    expect(criterion(r, 'topic')).toMatchObject({ state: 'unknown', code: 'PROFIL_ANAHTAR_YOK' });
  });

  it('folds glossary keys, so a capitalised key with diacritics still matches', () => {
    const profile = { ...PROFILE, keywords: ['Güneş enerjisi'] };
    const r = scoreCallForProfile(profile, call({ title: 'Solar rooftop schemes' }), {
      glossary: { 'GÜNEŞ ENERJİSİ': ['solar'] },
    });
    expect(criterion(r, 'topic').points).toBe(13);
  });

  it('uses a glossary entry to match a Turkish profile keyword against English text', () => {
    const profile = { ...PROFILE, keywords: ['yapay zeka'] };
    const without = scoreCallForProfile(profile, call({ title: 'AI in health care' }));
    expect(criterion(without, 'topic').points).toBe(0);
    const withGlossary = scoreCallForProfile(profile, call({ title: 'Artificial intelligence in health' }), {
      glossary: { 'yapay zeka': ['artificial intelligence'] },
    });
    expect(criterion(withGlossary, 'topic').points).toBe(13);
  });
});

describe('score over known weight', () => {
  it('does not count unknown criteria as zero', () => {
    const profile = { ...PROFILE, keywords: ['artificial intelligence', 'health', 'data'] };
    const r = scoreCallForProfile(profile, call({ title: 'Artificial intelligence, health and data' }));
    // Only the topic is known (40 of 100): 3 hits = full topic = 100 on the known scale.
    expect(r.knownWeight).toBe(40);
    expect(r.score).toBe(100);
    expect(r.confident).toBe(false);
  });

  it('is confident once at least CONFIDENT_WEIGHT of weight is known', () => {
    const r = scoreCallForProfile(PROFILE, call({ eligibleCountries: ['TR'], trl: 4, title: 'Health' }));
    expect(r.knownWeight).toBe(25 + 20 + 40);
    expect(r.knownWeight).toBeGreaterThanOrEqual(CONFIDENT_WEIGHT);
    expect(r.confident).toBe(true);
  });

  it('has no score when no criterion is known', () => {
    const r = scoreCallForProfile({ ...PROFILE, keywords: [] }, call());
    expect(r.score).toBeNull();
    expect(r.knownWeight).toBe(0);
  });
});

describe('keyword normalisation', () => {
  it('flattens JSON-encoded lists and drops empty entries and "[]"', () => {
    expect(normalizeKeywordList(['["A","B"]', 'C', ' ', '[]'])).toEqual(['A', 'B', 'C']);
  });

  it('keeps plain text that only starts with "[" when it is not JSON', () => {
    expect(normalizeKeywordList(['[not json'])).toEqual(['[not json']);
  });

  it('folds Turkish letters and diacritics on both sides', () => {
    expect(foldTerm('İklim Değişikliği')).toBe('iklim degisikligi');
    expect(foldTerm('Rüzgâr ENERJİSİ')).toBe('ruzgar enerjisi');
  });
});

describe('ranking', () => {
  it('puts blocked calls after eligible ones', () => {
    const open = scoreCallForProfile(PROFILE, call({ identifier: 'OPEN', title: 'Artificial intelligence, health' }));
    const blockedFull = scoreCallForProfile(
      PROFILE,
      call({ identifier: 'EU', eligibleCountries: ['EU'], title: 'Artificial intelligence, health and data' }),
    );
    expect(rankRuleScores([blockedFull, open]).map((r) => r.identifier)).toEqual(['OPEN', 'EU']);
  });

  it('puts confident scores before unconfident ones, then higher score first', () => {
    const confident = scoreCallForProfile(PROFILE, call({ identifier: 'C', eligibleCountries: ['TR'], trl: 4, title: 'Health' }));
    const topicOnly = scoreCallForProfile(PROFILE, call({ identifier: 'T', title: 'Artificial intelligence, health and data' }));
    expect(rankRuleScores([topicOnly, confident])[0]!.identifier).toBe('C');
  });

  it('breaks ties by identifier, so the order is deterministic', () => {
    const a = scoreCallForProfile(PROFILE, call({ identifier: 'B-2', title: 'Health' }));
    const b = scoreCallForProfile(PROFILE, call({ identifier: 'A-1', title: 'Health' }));
    expect(compareRuleScores(a, b)).toBeGreaterThan(0);
    expect(rankRuleScores([a, b]).map((r) => r.identifier)).toEqual(['A-1', 'B-2']);
  });
});
