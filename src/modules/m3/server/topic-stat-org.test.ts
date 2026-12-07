import { describe, expect, it } from 'vitest';

import { TENANT_ORG_TYPES, isOrgTypeFilter, topicStatOrgTypeFor } from './topic-stat-org';
import { buildTopicStatBreakdown, type TopicStatInput } from './topic-stat-breakdown';

describe('topicStatOrgTypeFor (kiracı OrgType → TopicStat kodu)', () => {
  // Sabitlenmiş tablo: bir değer değişirse bu test kırılır ve eşleme kararı yeniden onaylanır.
  it.each([
    ['SME', 'PRC'],
    ['LARGE', 'PRC'],
    ['CONSULTANCY', 'PRC'],
    ['UNIVERSITY', 'HES'],
    ['RESEARCH', 'REC'],
    ['PUBLIC', 'PUB'],
    ['MUNICIPALITY', 'PUB'],
    ['NGO', 'OTH'],
    ['CLUSTER', 'OTH'],
  ])('%s → %s', (tenant, topicStat) => {
    expect(topicStatOrgTypeFor(tenant)).toBe(topicStat);
  });

  it('every Tenant OrgType value maps to a code (no gap when the enum grows)', () => {
    for (const t of TENANT_ORG_TYPES) expect(topicStatOrgTypeFor(t)).not.toBeNull();
  });

  it('unknown, empty or null input maps to null instead of an invented code', () => {
    expect(topicStatOrgTypeFor(null)).toBeNull();
    expect(topicStatOrgTypeFor(undefined)).toBeNull();
    expect(topicStatOrgTypeFor('')).toBeNull();
    expect(topicStatOrgTypeFor('ACME')).toBeNull();
    expect(topicStatOrgTypeFor('sme')).toBeNull();
  });
});

describe('isOrgTypeFilter', () => {
  it('accepts ALL and the TopicStat codes only', () => {
    expect(isOrgTypeFilter('ALL')).toBe(true);
    expect(isOrgTypeFilter('PRC')).toBe(true);
    expect(isOrgTypeFilter('SME')).toBe(false);
    expect(isOrgTypeFilter('prc')).toBe(false);
  });
});

const row = (over: Partial<TopicStatInput> & { id: string }): TopicStatInput => ({
  topicId: null,
  topicPrefix: 'HORIZON-CL5-2025-02-D4',
  country: null,
  orgType: 'PRC',
  proposals: 100,
  funded: 10,
  successRate: 10,
  source: 'horizon-dashboard-2026Q3',
  ...over,
});

describe('buildTopicStatBreakdown', () => {
  const rows: TopicStatInput[] = [
    row({ id: 'a', orgType: 'PRC', successRate: 8 }),
    row({ id: 'b', orgType: 'HES', successRate: 20 }),
    row({ id: 'c', orgType: 'PRC', successRate: 12 }),
    row({ id: 'd', orgType: 'REC', successRate: null }), // oran yok → gösterilmez
    row({ id: 'e', orgType: null, successRate: 5 }),
    row({ id: 'f', orgType: 'PUB', successRate: Number.NaN }), // sonlu değil → gösterilmez
  ];

  it('drops rows without a finite rate; every shown line keeps its TopicStat id (kural 7)', () => {
    const out = buildTopicStatBreakdown(rows, 'ALL', null);
    const ids = out.groups.flatMap((g) => g.lines.map((l) => l.topicStatId)).sort();
    expect(ids).toEqual(['a', 'b', 'c', 'e']);
    expect(out.total).toBe(4);
  });

  it('highlights the preferred group first and sorts lines by rate descending', () => {
    const out = buildTopicStatBreakdown(rows, 'ALL', 'PRC');
    expect(out.groups[0]?.orgType).toBe('PRC');
    expect(out.groups[0]?.highlighted).toBe(true);
    expect(out.groups[0]?.lines.map((l) => l.topicStatId)).toEqual(['c', 'a']);
    expect(out.groups.find((g) => g.orgType === 'HES')?.highlighted).toBe(false);
  });

  it('keeps the fixed TopicStat order when no preference is given; unspecified goes last', () => {
    const out = buildTopicStatBreakdown(rows, 'ALL', null);
    expect(out.groups.map((g) => g.kind)).toEqual(['known', 'known', 'unspecified']);
    expect(out.groups.map((g) => g.orgType)).toEqual(['HES', 'PRC', null]);
  });

  it('a specific filter returns only that organisation type', () => {
    const out = buildTopicStatBreakdown(rows, 'PRC', 'HES');
    expect(out.total).toBe(2);
    expect(out.groups.map((g) => g.orgType)).toEqual(['PRC']);
  });

  it('empty input yields no groups', () => {
    expect(buildTopicStatBreakdown([], 'ALL', 'PRC')).toEqual({ filter: 'ALL', groups: [], total: 0 });
  });
});

describe('buildTopicStatBreakdown: tanınmayan kurum kodu (NG-465 B1)', () => {
  it('an unknown stored code gets its own group with the raw code, not the "unspecified" group', () => {
    const rows: TopicStatInput[] = [
      row({ id: 'acme-1', orgType: 'ACME', successRate: 7 }),
      row({ id: 'none-1', orgType: null, successRate: 5 }),
    ];
    const out = buildTopicStatBreakdown(rows, 'ALL', null);
    const unknown = out.groups.find((g) => g.kind === 'unknown');
    expect(unknown).toBeDefined();
    expect(unknown?.rawCode).toBe('ACME');
    expect(unknown?.orgType).toBeNull();
    expect(unknown?.lines.map((l) => l.topicStatId)).toEqual(['acme-1']);
    // Belirtilmemiş ayrı grupta kalır; ACME kaydı onunla birleşmez.
    const unspecified = out.groups.find((g) => g.kind === 'unspecified');
    expect(unspecified?.lines.map((l) => l.topicStatId)).toEqual(['none-1']);
  });

  it('normalises the case of an unknown code and sorts unknown groups after known, before unspecified', () => {
    const rows: TopicStatInput[] = [
      row({ id: 'z', orgType: 'zeta', successRate: 3 }),
      row({ id: 'n', orgType: null, successRate: 4 }),
      row({ id: 'p', orgType: 'PRC', successRate: 9 }),
      row({ id: 'a', orgType: 'acme', successRate: 2 }),
    ];
    const out = buildTopicStatBreakdown(rows, 'ALL', null);
    expect(out.groups.map((g) => g.kind)).toEqual(['known', 'unknown', 'unknown', 'unspecified']);
    expect(out.groups.slice(1, 3).map((g) => g.rawCode)).toEqual(['ACME', 'ZETA']);
  });

  it('a stored code that is literally "UNSPECIFIED" is not merged into the unspecified group', () => {
    const rows: TopicStatInput[] = [
      row({ id: 'lit', orgType: 'UNSPECIFIED', successRate: 6 }),
      row({ id: 'nul', orgType: null, successRate: 6 }),
    ];
    const out = buildTopicStatBreakdown(rows, 'ALL', null);
    expect(out.groups.find((g) => g.kind === 'unknown')?.lines.map((l) => l.topicStatId)).toEqual(['lit']);
    expect(out.groups.find((g) => g.kind === 'unspecified')?.lines.map((l) => l.topicStatId)).toEqual(['nul']);
  });
});
