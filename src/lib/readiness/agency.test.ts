import { createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';
import tr from '../../../messages/tr.json';
import { REGIONAL_PROGRAM_SEED } from '../../../prisma/regional-programs-seed';
import { agencyFor, agencyName, provinceList, type ReadinessAgency } from './agency';
import { TR_PROVINCES, type TrProvince } from './provinces';
import { loadPublishedAgencies } from './published-agencies';
import { READINESS_QUESTIONS, type AnswerValue, type ReadinessAnswers } from './questions';
import { READINESS_ORG_TYPES, recommendationCount, scoreReadiness } from './score';

const all = (value: AnswerValue): ReadinessAnswers =>
  Object.fromEntries(READINESS_QUESTIONS.map((q) => [q.id, value]));

/** The registry as seeded (26 agencies, 81 provinces), in the shape the loader hands to the client. */
const AGENCIES: ReadinessAgency[] = REGIONAL_PROGRAM_SEED.flatMap((a) =>
  a.published && a.officialUrl
    ? [{ agencyKey: a.agencyKey, nameTr: a.nameTr, nameEn: a.nameEn, abbreviation: a.abbreviation, officialUrl: a.officialUrl, provinces: [...a.provinces] }]
    : [],
);
const LEVELS = [
  [0, 'baslangic'],
  [1, 'gelisen'],
  [2, 'hazir'],
] as const;
const LOCAL = ['municipality', 'metropolitan', 'union_of_municipalities'] as const;
const byKey = (key: string) => AGENCIES.find((a) => a.agencyKey === key)!;

describe('the chosen province’s agency is always one of the suggestions', () => {
  const EXPECTED: ReadonlyArray<readonly [TrProvince, string]> = [
    ['Trabzon', 'doka'],
    ['Rize', 'doka'],
    ['Erzurum', 'kudaka'],
    ['Van', 'daka'],
    ['Gaziantep', 'ipekyolu'],
    ['İzmir', 'izka'],
    ['İstanbul', 'istka'],
  ];
  for (const [province, key] of EXPECTED) {
    for (const [value, level] of LEVELS) {
      it(`${province} · ${level} → ${key}`, () => {
        const r = scoreReadiness(all(value), 'municipality', { province, agencies: AGENCIES });
        expect(r.level).toBe(level);
        expect(r.agency?.agencyKey).toBe(key);
        expect(r.recommended).toHaveLength(2);
        expect(recommendationCount(r)).toBe(3);
      });
    }
  }

  // One test per province and level, so the raw output lists all 243.
  it.each(TR_PROVINCES.flatMap((p) => LEVELS.map(([v, level]) => [p, level, v] as const)))(
    '81×3 %s · %s',
    (province, _level, value) => {
      const owner = REGIONAL_PROGRAM_SEED.find((a) => a.provinces.includes(province))!;
      for (const orgType of LOCAL) {
        const r = scoreReadiness(all(value), orgType, { province, agencies: AGENCIES });
        expect(r.agency?.agencyKey, orgType).toBe(owner.agencyKey);
        expect(recommendationCount(r), orgType).toBe(3);
      }
    },
  );

  it('the other two places follow the ranking used without an agency', () => {
    for (const [value] of LEVELS) {
      const without = scoreReadiness(all(value), 'municipality', { province: 'Trabzon' });
      const withAgency = scoreReadiness(all(value), 'municipality', { province: 'Trabzon', agencies: AGENCIES });
      expect(without.agency).toBeNull();
      expect(withAgency.recommended).toEqual(without.recommended.slice(0, 2));
    }
  });
});

describe('no agency is suggested', () => {
  it('without a province, for any org type or level', () => {
    for (const orgType of READINESS_ORG_TYPES) {
      for (const [value] of LEVELS) {
        for (const province of [null, undefined]) {
          expect(scoreReadiness(all(value), orgType, { province, agencies: AGENCIES }).agency).toBeNull();
        }
      }
    }
  });

  it('to a development agency, neither its own nor another one', () => {
    for (const province of TR_PROVINCES) {
      expect(agencyFor('development_agency', province, AGENCIES)).toBeNull();
    }
  });

  it('when the province’s agency is not in the published list; the catalogue fills all 3 places', () => {
    const published = AGENCIES.filter((a) => a.agencyKey !== 'doka');
    const r = scoreReadiness(all(0), 'municipality', { province: 'Trabzon', agencies: published });
    expect(r.agency).toBeNull();
    expect(r.recommended).toHaveLength(3);
  });
});

describe('number of programmes in the heading', () => {
  it('a development agency gets 3 with and without a province, at every level', () => {
    for (const province of [null, ...TR_PROVINCES]) {
      for (const [value] of LEVELS) {
        const r = scoreReadiness(all(value), 'development_agency', { province, agencies: AGENCIES });
        expect(recommendationCount(r), String(province)).toBe(3);
      }
    }
  });

  it('a union without a province gets 2, and the heading says 2', () => {
    const r = scoreReadiness(all(1), 'union_of_municipalities', { agencies: AGENCIES });
    const count = recommendationCount(r);
    expect(count).toBe(2);
    const tTr = createTranslator({ locale: 'tr', messages: tr, namespace: 'readiness' });
    const tEn = createTranslator({ locale: 'en', messages: en, namespace: 'readiness' });
    expect(tTr('recommended_title', { count })).toBe('Size önerilen 2 program');
    expect(tEn('recommended_title', { count })).toBe('2 programmes for you');
    expect(tEn('recommended_title', { count: 1 })).toBe('1 programme for you');
    expect(tTr('recommended_title', { count: 0 })).toBe('Size önerilen programlar');
    expect(tEn('recommended_title', { count: 0 })).toBe('Programmes for you');
  });
});

describe('agency text comes from the record', () => {
  const text = (locale: 'tr' | 'en', key: string) => {
    const a = byKey(key);
    const t = createTranslator({ locale, messages: locale === 'tr' ? tr : en, namespace: 'readiness' });
    return t('agency_text', { count: a.provinces.length, provinces: provinceList(a.provinces, locale) });
  };

  it('several provinces: alphabetical, with the language’s own conjunction', () => {
    expect(text('tr', 'oka')).toContain('Amasya, Çorum, Samsun ve Tokat illerinde');
    expect(text('en', 'oka')).toContain('the provinces of Amasya, Çorum, Samsun and Tokat');
    expect(text('tr', 'cukurova')).toContain('Adana ve Mersin illerinde');
  });

  it('a single province: singular', () => {
    expect(text('tr', 'izka')).toContain('İzmir ilinde');
    expect(text('tr', 'izka')).not.toContain('illerinde');
    expect(text('en', 'izka')).toContain('the province of İzmir');
  });

  it('an agency without an abbreviation shows its name only', () => {
    expect(agencyName(byKey('zafer'), 'tr')).toBe('Zafer Kalkınma Ajansı');
    expect(agencyName(byKey('karacadag'), 'en')).toBe('Karacadag Development Agency');
    expect(agencyName(byKey('oka'), 'tr')).toBe('Orta Karadeniz Kalkınma Ajansı (OKA)');
  });
});

describe('loadPublishedAgencies', () => {
  const row = { ...byKey('doka'), nuts2Code: 'TR90', lastVerifiedAt: new Date('2026-12-28T00:00:00Z') };

  it('hands only the fields the page shows to the client', async () => {
    expect(await loadPublishedAgencies(async () => [row])).toEqual([byKey('doka')]);
  });

  it('an unreadable registry gives an empty list and a warning, not an error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await loadPublishedAgencies(() => Promise.reject(new Error('db down')))).toEqual([]);
      expect(await loadPublishedAgencies(() => new Promise(() => {}), 20)).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
    const r = scoreReadiness(all(0), 'municipality', { province: 'Trabzon', agencies: [] });
    expect(recommendationCount(r)).toBe(3);
  });
});
