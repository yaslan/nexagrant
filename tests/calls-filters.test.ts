import { describe, expect, test } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  countryEligibilityTokens,
  parseCallFilters,
  rowTrlFit,
  topicAdmitsCountry,
  topicFilterWhere,
} from '../src/lib/calls-filters';
import { EU_EEA_CH } from '../src/lib/adapters/schemas/common';
import { ISO_3166_ALPHA2 } from '../src/lib/iso-country';
import { callTrlRangeOf, scoreWithTrlFit } from '../src/lib/scoring/trl-fit';

/** NG-46 — the calls API filters (applicant type, TRL) and the per-row TRL fit. */

const params = (query: string) => new URLSearchParams(query);

function parsed(query: string) {
  const r = parseCallFilters(params(query));
  if (!r.ok) throw new Error(`expected ok, got ${r.field}: ${r.message}`);
  return r.filters;
}

describe('parseCallFilters', () => {
  test('no filter parameter → no filter (the old query is untouched)', () => {
    expect(parsed('status=OPEN&programme=HE&limit=5')).toEqual({});
    expect(topicFilterWhere(parsed(''))).toEqual([]);
  });

  test('empty values are treated as absent', () => {
    expect(parsed('orgType=&trlMin=&ideaTrl=')).toEqual({});
  });

  test('reads every filter', () => {
    expect(parsed('orgType=SME&trlMin=3&trlMax=6&includeUnknownTrl=true&ideaTrl=4')).toEqual({
      orgType: 'SME',
      trlMin: 3,
      trlMax: 6,
      includeUnknownTrl: true,
      ideaTrl: 4,
    });
  });

  test.each([
    ['trlMin=0', 'trlMin'],
    ['trlMax=10', 'trlMax'],
    ['ideaTrl=3.5', 'ideaTrl'],
    ['trlMin=abc', 'trlMin'],
    ['trlMin=7&trlMax=3', 'trlMin'],
    ['includeUnknownTrl=yes', 'includeUnknownTrl'],
    ['orgType=SME%27%3B--', 'orgType'],
    ['orgType=1SME', 'orgType'],
  ])('rejects %s', (query, field) => {
    const r = parseCallFilters(params(query));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.field).toBe(field);
  });
});

describe('topicFilterWhere', () => {
  test('TRL range leaves unknown (NULL) topics out by default', () => {
    expect(topicFilterWhere(parsed('trlMin=3&trlMax=6'))).toEqual([{ trl: { gte: 3, lte: 6 } }]);
  });

  test('one bound alone', () => {
    expect(topicFilterWhere(parsed('trlMax=4'))).toEqual([{ trl: { lte: 4 } }]);
  });

  test('includeUnknownTrl=true keeps NULL-TRL topics', () => {
    expect(topicFilterWhere(parsed('trlMin=5&includeUnknownTrl=true'))).toEqual([
      { OR: [{ trl: { gte: 5 } }, { trl: null }] },
    ]);
  });

  test('includeUnknownTrl alone is not a filter', () => {
    expect(topicFilterWhere(parsed('includeUnknownTrl=true'))).toEqual([]);
  });

  test('ideaTrl alone is not a filter', () => {
    expect(topicFilterWhere(parsed('ideaTrl=5'))).toEqual([]);
  });

  test('orgType matches the listed code in any case, and calls with no restriction', () => {
    expect(topicFilterWhere(parsed('orgType=sme'))).toEqual([
      {
        call: {
          OR: [
            { eligibleApplicantTypes: { hasSome: ['sme', 'SME'] } },
            { eligibleApplicantTypes: { isEmpty: true } },
          ],
        },
      },
    ]);
  });
});

describe('country filter (Topic.eligibility.eligibleCountries)', () => {
  test('reads an ISO code in any case, upper-cased', () => {
    expect(parsed('country=tr')).toEqual({ country: 'TR' });
    expect(parsed('country=DE&orgType=SME')).toEqual({ country: 'DE', orgType: 'SME' });
  });

  test.each(['TUR', 'T', '1A', 'D3', 'XX', 'EU', 'UK', 'ZZ', 'T%C3%9C', 'TR%27--'])('rejects country=%s', (code) => {
    const r = parseCallFilters(params(`country=${code}`));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.field).toBe('country');
  });

  test('the ISO list holds the 249 assigned codes', () => {
    expect(ISO_3166_ALPHA2.size).toBe(249);
    for (const code of ['TR', 'DE', 'GB', 'GR', 'CH', 'NO', 'AQ']) expect(ISO_3166_ALPHA2.has(code)).toBe(true);
  });

  test('empty list, missing key or null → kept (no restriction recorded)', () => {
    expect(topicAdmitsCountry({ eligibleCountries: [] }, 'TR')).toBe(true);
    expect(topicAdmitsCountry({}, 'TR')).toBe(true);
    expect(topicAdmitsCountry({ eligibleCountries: null }, 'TR')).toBe(true);
    expect(topicAdmitsCountry(null, 'TR')).toBe(true);
  });

  test('listed country → kept; another country → left out', () => {
    expect(topicAdmitsCountry({ eligibleCountries: ['TR'] }, 'TR')).toBe(true);
    expect(topicAdmitsCountry({ eligibleCountries: ['TR'] }, 'DE')).toBe(false);
    expect(topicAdmitsCountry({ eligibleCountries: ['DE', 'FR'] }, 'TR')).toBe(false);
  });

  test('EU/EEA/CH group tokens: members match, TR (associated) does not', () => {
    const euOnly = { eligibleCountries: [...EU_EEA_CH] };
    expect(topicAdmitsCountry(euOnly, 'DE')).toBe(true);
    expect(topicAdmitsCountry(euOnly, 'NO')).toBe(true);
    expect(topicAdmitsCountry(euOnly, 'CH')).toBe(true);
    expect(topicAdmitsCountry(euOnly, 'TR')).toBe(false);
    expect(topicAdmitsCountry({ eligibleCountries: ['EU'] }, 'NO')).toBe(false);
    expect(countryEligibilityTokens('DE')).toEqual(['DE', 'EU', 'EEA']);
    expect(countryEligibilityTokens('NO')).toEqual(['NO', 'EEA']);
    expect(countryEligibilityTokens('CH')).toEqual(['CH']);
    expect(countryEligibilityTokens('TR')).toEqual(['TR']);
  });

  test('the group tokens are the ones the adapters write', () => {
    // A change to inferEligibilityFromText's tokens must change countryEligibilityTokens too.
    expect([...EU_EEA_CH].sort()).toEqual(['CH', 'EEA', 'EU']);
  });

  test('where fragment: missing/null, empty, then one array_contains per token', () => {
    const path = ['eligibleCountries'];
    expect(topicFilterWhere(parsed('country=de'))).toEqual([
      {
        OR: [
          { eligibility: { path, equals: Prisma.AnyNull } },
          { eligibility: { path, equals: [] } },
          { eligibility: { path, array_contains: ['DE'] } },
          { eligibility: { path, array_contains: ['EU'] } },
          { eligibility: { path, array_contains: ['EEA'] } },
        ],
      },
    ]);
  });
});

describe('TRL fit from the topic TRL', () => {
  test('callTrlRangeOf: a stored TRL is [trl, trl]; NULL or out of range is unknown', () => {
    expect(callTrlRangeOf(5)).toEqual([5, 5]);
    expect(callTrlRangeOf(null)).toBeNull();
    expect(callTrlRangeOf(undefined)).toBeNull();
    expect(callTrlRangeOf(0)).toBeNull();
    expect(callTrlRangeOf(10)).toBeNull();
  });

  test('the same topic scores differently for idea TRL 3 and 8', () => {
    const range = callTrlRangeOf(6);
    const at3 = scoreWithTrlFit(80, 3, range);
    const at8 = scoreWithTrlFit(80, 8, range);
    expect(at3.reason).toBe('scored');
    expect(at8.reason).toBe('scored');
    expect(at3.score).not.toBe(at8.score);
    expect(scoreWithTrlFit(80, 6, range).score).toBe(80);
  });

  test('unknown topic TRL keeps the score neutral', () => {
    expect(scoreWithTrlFit(80, 3, callTrlRangeOf(null))).toMatchObject({
      score: 80,
      trlFactor: null,
      reason: 'call_trl_unknown',
    });
  });

  test('rowTrlFit: null without ideaTrl; neutral on unknown topic TRL', () => {
    expect(rowTrlFit(undefined, 5)).toBeNull();
    expect(rowTrlFit(4, null)).toEqual({ factor: null, reason: 'call_trl_unknown' });
    expect(rowTrlFit(5, 5)).toEqual({ factor: 1, reason: 'scored' });
    const near = rowTrlFit(4, 6);
    const far = rowTrlFit(1, 9);
    expect(near?.factor).toBeGreaterThan(far?.factor ?? 1);
  });
});
