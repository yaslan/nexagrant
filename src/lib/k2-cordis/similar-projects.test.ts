import { describe, expect, test } from 'vitest';
import {
  SIMILAR_PROJECTS_MAX_LIMIT,
  SIMILAR_PROJECTS_MAX_TERMS,
  SIMILAR_PROJECTS_MIN,
  clampSimilarLimit,
  classifySimilarResult,
  eurToCents,
  toSimilarProject,
  topicClusterPattern,
  topicFamilyPattern,
  topicSearchTerms,
} from './similar-projects';

/** NG-50 (BE-16) — the pure parts of the similar-funded-projects query. */

describe('topicFamilyPattern: same topic in another year', () => {
  test.each([
    ['HORIZON-CL5-2026-D4-01', 'HORIZON-CL5-____-D4-01%'],
    ['HORIZON-CL5-2024-D3-01-02', 'HORIZON-CL5-____-D3-01-02%'],
    ['EUROSTARS-2026-01-01', 'EUROSTARS-____-01-01%'],
    ['TUBITAK-1001-2026-Q4-01', 'TUBITAK-1001-____-Q4-01%'],
  ])('%s → %s', (id, pattern) => {
    expect(topicFamilyPattern(id)).toBe(pattern);
  });

  test('no year segment, or nothing after it → null', () => {
    expect(topicFamilyPattern('ERC-STG')).toBeNull();
    expect(topicFamilyPattern('ERC-2022')).toBeNull();
    expect(topicFamilyPattern('2024-CL5-01')).toBeNull();
  });
});

describe('topicClusterPattern: same cluster, two segments before the year', () => {
  test('HORIZON-CL5-2026-D4-01 → HORIZON-CL5-%', () => {
    expect(topicClusterPattern('HORIZON-CL5-2026-D4-01')).toBe('HORIZON-CL5-%');
  });
  test('a bare programme name would match the whole programme → null', () => {
    expect(topicClusterPattern('EUROSTARS-2026-01-01')).toBeNull();
    expect(topicClusterPattern('ERC-STG')).toBeNull();
  });
});

describe('topicSearchTerms', () => {
  test('title and keywords first, noise and short words out, de-duplicated', () => {
    const terms = topicSearchTerms({
      identifier: 'X',
      title: 'Hydrogen Valleys for the Energy Transition',
      keywords: ['hydrogen', 'electrolysers', 'AI'],
      description: 'Expected outcome: regional hydrogen ecosystems.',
    });
    expect(terms).toEqual(['hydrogen', 'valleys', 'energy', 'transition', 'electrolysers', 'regional', 'ecosystems']);
  });

  test('only letters and digits survive, so no tsquery operator reaches to_tsquery', () => {
    const terms = topicSearchTerms({
      identifier: 'X',
      title: "solar & wind | grid's ! (storage) <-> 2026 'quote' :* öğrenme",
      keywords: [],
      description: null,
    });
    for (const t of terms) expect(t).toMatch(/^[\p{L}\p{N}]+$/u);
    expect(terms).toEqual(['solar', 'wind', 'grid', 'storage', 'quote', 'öğrenme']);
  });

  test(`caps at ${SIMILAR_PROJECTS_MAX_TERMS} terms`, () => {
    const many = Array.from({ length: 60 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}${i}`).join(' ');
    expect(topicSearchTerms({ identifier: 'X', title: many, keywords: [], description: null })).toHaveLength(
      SIMILAR_PROJECTS_MAX_TERMS,
    );
  });

  test('an empty topic text gives no term (the query then matches by topic code only)', () => {
    expect(topicSearchTerms({ identifier: 'X', title: 'the call', keywords: [], description: null })).toEqual([]);
  });
});

describe('eurToCents: CORDIS whole EUR → integer cents', () => {
  test('exact × 100 from bigint and from the ::text a raw query returns', () => {
    expect(eurToCents(BigInt(4999750))).toBe(499975000);
    expect(eurToCents('2999562')).toBe(299956200);
    expect(eurToCents('0')).toBe(0);
  });
  test('absent → null; past the safe-integer range → null, never a rounded number', () => {
    expect(eurToCents(null)).toBeNull();
    expect(eurToCents(undefined)).toBeNull();
    expect(eurToCents('900719925474099')).toBeNull();
  });
});

describe('classifySimilarResult: the empty-data warning is its own status', () => {
  test('no CORDIS grant at all → no_data, even when found is 0', () => {
    expect(classifySimilarResult(0, 0)).toBe('no_data');
  });
  test('grants exist but none matches → no_match', () => {
    expect(classifySimilarResult(0, 24000)).toBe('no_match');
  });
  test(`1..${SIMILAR_PROJECTS_MIN - 1} → insufficient; ${SIMILAR_PROJECTS_MIN}+ → ok`, () => {
    expect(classifySimilarResult(SIMILAR_PROJECTS_MIN - 1, 24000)).toBe('insufficient');
    expect(classifySimilarResult(SIMILAR_PROJECTS_MIN, 24000)).toBe('ok');
  });
});

describe('clampSimilarLimit', () => {
  test('never below the minimum, never above the cap, default 10', () => {
    expect(clampSimilarLimit(undefined)).toBe(10);
    expect(clampSimilarLimit(1)).toBe(SIMILAR_PROJECTS_MIN);
    expect(clampSimilarLimit(999)).toBe(SIMILAR_PROJECTS_MAX_LIMIT);
  });
});

describe('toSimilarProject', () => {
  const row = {
    id: '101138623',
    acronym: 'HYCOOL-IT',
    title: 'Hydrogen cooling',
    framework: 'HORIZON',
    status: 'SIGNED',
    startDate: new Date('2024-01-01T00:00:00Z'),
    endDate: null,
    totalCost: '3500000',
    ecMaxContribution: '2999566',
    importedAt: new Date('2026-11-01T00:00:00Z'),
    sameTopic: false,
    sameFamily: true,
    sameCluster: true,
    keywordRank: 0.3333,
    score: 3.33333,
    topicCodes: ['HORIZON-CL5-2023-D4-01-05'],
  };
  const member = (organisationId: string, role: string, country: string | null, ec: string | null) => ({
    projectId: row.id,
    organisationId,
    name: `ORG ${organisationId}`,
    country,
    activityType: 'PRC',
    sme: false,
    role,
    ecContribution: ec,
  });

  test('budget in cents, coordinator, distinct sorted countries, signals and evidence', () => {
    const p = toSimilarProject(row, [
      member('1', 'coordinator', 'IT', '1000000'),
      member('2', 'participant', 'DE', '500000'),
      member('3', 'participant', 'IT', null),
      member('4', 'thirdParty', null, null),
    ]);
    expect(p.budget).toEqual({ currency: 'EUR', totalCostCents: 350000000, ecMaxContributionCents: 299956600 });
    expect(p.consortium.size).toBe(4);
    expect(p.consortium.countries).toEqual(['DE', 'IT']);
    expect(p.consortium.coordinator).toMatchObject({ organisationId: '1', country: 'IT', ecContributionCents: 100000000 });
    expect(p.consortium.members[2]?.ecContributionCents).toBeNull();
    expect(p.similarity).toEqual({ score: 3.333, matchedBy: ['same_topic_other_year', 'same_cluster', 'keyword'] });
    expect(p.evidence).toEqual({ source: 'CORDIS', projectId: '101138623', importedAt: '2026-11-01T00:00:00.000Z' });
    expect(p.cordisUrl).toBe('https://cordis.europa.eu/project/id/101138623');
  });

  test('an exact topic match is not also reported as "other year"; no coordinator → null', () => {
    const p = toSimilarProject({ ...row, sameTopic: true, sameFamily: true, sameCluster: false, keywordRank: 0 }, [
      member('2', 'participant', 'DE', '1'),
    ]);
    expect(p.similarity.matchedBy).toEqual(['same_topic']);
    expect(p.consortium.coordinator).toBeNull();
  });
});
