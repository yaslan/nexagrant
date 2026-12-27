import { describe, expect, test } from 'vitest';
import { REGIONAL_PROGRAM_SEED } from '../prisma/regional-programs-seed';
import { TR_PROVINCES } from '@/lib/readiness/provinces';
import { canPublish, isVerifiedStatus, planBulkRoute, validateOfficialUrl } from '@/lib/regional-programs/rules';

/** NG-635: pure rules and the seed data invariants (no database). */

describe('validateOfficialUrl', () => {
  test('accepts an https address and returns its normalised form', () => {
    expect(validateOfficialUrl('https://istka.org.tr/destek-turleri')).toBe('https://istka.org.tr/destek-turleri');
    expect(validateOfficialUrl('  https://geka.gov.tr/tr/x  ')).toBe('https://geka.gov.tr/tr/x');
  });
  test('rejects http, other schemes, credentials, empty and malformed input', () => {
    expect(validateOfficialUrl('http://istka.org.tr')).toBeNull();
    expect(validateOfficialUrl('javascript:alert(1)')).toBeNull();
    expect(validateOfficialUrl('ftp://x.gov.tr')).toBeNull();
    expect(validateOfficialUrl('https://user:pw@x.gov.tr')).toBeNull();
    expect(validateOfficialUrl('')).toBeNull();
    expect(validateOfficialUrl('not a url')).toBeNull();
    expect(validateOfficialUrl(undefined)).toBeNull();
    expect(validateOfficialUrl(`https://x.gov.tr/${'a'.repeat(2050)}`)).toBeNull();
  });
});

describe('isVerifiedStatus', () => {
  test('only HTTP 200 counts as verified', () => {
    expect(isVerifiedStatus(200)).toBe(true);
    for (const s of [301, 302, 404, 500, 0]) expect(isVerifiedStatus(s)).toBe(false);
  });
});

describe('canPublish', () => {
  const when = new Date('2026-12-28T00:00:00Z');
  test('needs both a link and a verification date', () => {
    expect(canPublish({ officialUrl: 'https://a.gov.tr', lastVerifiedAt: when })).toBe(true);
    expect(canPublish({ officialUrl: null, lastVerifiedAt: when })).toBe(false);
    expect(canPublish({ officialUrl: 'https://a.gov.tr', lastVerifiedAt: null })).toBe(false);
    expect(canPublish({ officialUrl: '', lastVerifiedAt: when })).toBe(false);
  });
});

describe('planBulkRoute', () => {
  const T1 = 'tenant-1';
  const T2 = 'tenant-2';
  const provinces = ['Trabzon', 'Rize', 'Giresun'];

  test('fills only provinces without an active route by default', () => {
    const plan = planBulkRoute(provinces, [{ province: 'Rize', tenantId: T2 }], T1, false);
    expect(plan.preview.empty).toEqual(['Giresun', 'Trabzon']);
    expect(plan.preview.alreadyRouted).toEqual([{ province: 'Rize', tenantId: T2, same: false }]);
    expect(plan.writes).toEqual([
      { province: 'Giresun', fromTenantId: null },
      { province: 'Trabzon', fromTenantId: null },
    ]);
  });

  test('overwrite moves active routes to a different target, never a same-target one', () => {
    const plan = planBulkRoute(provinces, [{ province: 'Rize', tenantId: T2 }, { province: 'Trabzon', tenantId: T1 }], T1, true);
    expect(plan.writes).toEqual([
      { province: 'Giresun', fromTenantId: null },
      { province: 'Rize', fromTenantId: T2 },
    ]);
    expect(plan.preview.alreadyRouted.find((r) => r.province === 'Trabzon')).toEqual({ province: 'Trabzon', tenantId: T1, same: true });
  });

  test('an empty agency (no provinces) plans nothing', () => {
    expect(planBulkRoute([], [], T1, true)).toEqual({ preview: { empty: [], alreadyRouted: [] }, writes: [] });
  });
});

describe('REGIONAL_PROGRAM_SEED', () => {
  const all = REGIONAL_PROGRAM_SEED.flatMap((a) => a.provinces);
  test('26 agencies, unique keys and Düzey 2 codes', () => {
    expect(REGIONAL_PROGRAM_SEED).toHaveLength(26);
    expect(new Set(REGIONAL_PROGRAM_SEED.map((a) => a.agencyKey)).size).toBe(26);
    expect(new Set(REGIONAL_PROGRAM_SEED.map((a) => a.nuts2Code)).size).toBe(26);
    for (const a of REGIONAL_PROGRAM_SEED) expect(a.nuts2Code).toMatch(/^TR[0-9A-Z]{2}$/);
  });
  test('81 provinces, each mapped exactly once, all spelled as TR_PROVINCES', () => {
    expect(all).toHaveLength(81);
    expect(new Set(all).size).toBe(81);
    const known = new Set<string>(TR_PROVINCES);
    for (const p of all) expect(known.has(p)).toBe(true);
    expect(new Set(all)).toEqual(known);
  });
  test('every agency with a link is verified; no agency is published without a link', () => {
    for (const a of REGIONAL_PROGRAM_SEED) {
      if (a.officialUrl !== null) expect(validateOfficialUrl(a.officialUrl)).toBe(a.officialUrl);
      if (a.published) {
        const verified = a.verifiedAt === null ? null : new Date(a.verifiedAt);
        expect(canPublish({ officialUrl: a.officialUrl, lastVerifiedAt: verified })).toBe(true);
      }
    }
  });
});
