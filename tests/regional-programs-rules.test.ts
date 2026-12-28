import { describe, expect, test } from 'vitest';
import { REGIONAL_PROGRAM_SEED } from '../prisma/regional-programs-seed';
import { TR_PROVINCES } from '@/lib/readiness/provinces';
import { canPublish, isVerifiedStatus, isWriteConflict, planBulkRoute, samePreview, validateOfficialUrl } from '@/lib/regional-programs/rules';

/** NG-635: pure rules and the seed data invariants (no database). */

describe('isWriteConflict (NG-637 N-2)', () => {
  test('the measured Prisma P2034 deadlock error is a write conflict', () => {
    expect(isWriteConflict({ name: 'PrismaClientKnownRequestError', code: 'P2034', meta: { driverAdapterError: { cause: { originalCode: '40P01' } } } })).toBe(true);
  });

  test('the measured P2010 deadlock of a raw query (lockTenantRows) is a write conflict too (NG-637 D-1)', () => {
    const raw = { name: 'PrismaClientKnownRequestError', code: 'P2010', meta: { driverAdapterError: { name: 'DriverAdapterError', cause: { originalCode: '40P01', originalMessage: 'deadlock detected', kind: 'TransactionWriteConflict' } } } };
    expect(isWriteConflict(raw)).toBe(true);
  });

  test('other P2010 raw-query errors are not write conflicts: connection, privilege, check (NG-637 D-1)', () => {
    const adapter = (originalCode: string) => ({ code: 'P2010', meta: { driverAdapterError: { cause: { originalCode } } } });
    expect(isWriteConflict(adapter('08006'))).toBe(false);
    expect(isWriteConflict(adapter('42501'))).toBe(false);
    expect(isWriteConflict(adapter('23514'))).toBe(false);
    expect(isWriteConflict({ code: 'P2010' })).toBe(false);
    expect(isWriteConflict({ code: 'P2010', meta: { driverAdapterError: { cause: { code: '40P01' } } } })).toBe(false);
  });

  test('other errors, unique violations included, are not write conflicts', () => {
    expect(isWriteConflict({ code: 'P2002' })).toBe(false);
    expect(isWriteConflict(new Error('boom'))).toBe(false);
    expect(isWriteConflict(null)).toBe(false);
  });
});

describe('samePreview (NG-637 Ö-2)', () => {
  const shown = { empty: ['Bolu', 'Zonguldak'], alreadyRouted: [{ province: 'Bartın', tenantId: 't_b', same: false }] };

  test('the same plan in another order is the same plan', () => {
    expect(samePreview(shown, { empty: ['Zonguldak', 'Bolu'], alreadyRouted: [...shown.alreadyRouted] })).toBe(true);
  });

  test('a province that got a route since the preview makes the plan different', () => {
    const moved = { empty: ['Bolu'], alreadyRouted: [{ province: 'Bartın', tenantId: 't_b', same: false }, { province: 'Zonguldak', tenantId: 't_c', same: false }] };
    expect(samePreview(shown, moved)).toBe(false);
  });

  test('a route moved to another consultancy, or to the target itself, is a different plan', () => {
    expect(samePreview(shown, { empty: shown.empty, alreadyRouted: [{ province: 'Bartın', tenantId: 't_x', same: false }] })).toBe(false);
    expect(samePreview(shown, { empty: shown.empty, alreadyRouted: [{ province: 'Bartın', tenantId: 't_b', same: true }] })).toBe(false);
  });
});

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

/** The card's table (NG-635, source of the seed), row by row: agency (short name) | code | provinces. */
const CARD_TABLE = `İstanbul Kalkınma Ajansı (İSTKA) | TR10 | İstanbul
Trakya Kalkınma Ajansı (TRAKYAKA) | TR21 | Tekirdağ, Edirne, Kırklareli
Güney Marmara Kalkınma Ajansı (GMKA) | TR22 | Balıkesir, Çanakkale
İzmir Kalkınma Ajansı (İZKA) | TR31 | İzmir
Güney Ege Kalkınma Ajansı (GEKA) | TR32 | Aydın, Denizli, Muğla
Zafer Kalkınma Ajansı | TR33 | Manisa, Afyonkarahisar, Kütahya, Uşak
Bursa Eskişehir Bilecik Kalkınma Ajansı (BEBKA) | TR41 | Bursa, Eskişehir, Bilecik
Doğu Marmara Kalkınma Ajansı (MARKA) | TR42 | Kocaeli, Sakarya, Düzce, Bolu, Yalova
Ankara Kalkınma Ajansı (ANKARAKA) | TR51 | Ankara
Mevlana Kalkınma Ajansı (MEVKA) | TR52 | Konya, Karaman
Batı Akdeniz Kalkınma Ajansı (BAKA) | TR61 | Antalya, Isparta, Burdur
Çukurova Kalkınma Ajansı (ÇKA) | TR62 | Adana, Mersin
Doğu Akdeniz Kalkınma Ajansı (DOĞAKA) | TR63 | Hatay, Kahramanmaraş, Osmaniye
Ahiler Kalkınma Ajansı (AHİKA) | TR71 | Kırıkkale, Aksaray, Niğde, Nevşehir, Kırşehir
Orta Anadolu Kalkınma Ajansı (ORAN) | TR72 | Kayseri, Sivas, Yozgat
Batı Karadeniz Kalkınma Ajansı (BAKKA) | TR81 | Zonguldak, Karabük, Bartın
Kuzey Anadolu Kalkınma Ajansı (KUZKA) | TR82 | Kastamonu, Çankırı, Sinop
Orta Karadeniz Kalkınma Ajansı (OKA) | TR83 | Samsun, Tokat, Çorum, Amasya
Doğu Karadeniz Kalkınma Ajansı (DOKA) | TR90 | Trabzon, Ordu, Giresun, Rize, Artvin, Gümüşhane
Kuzeydoğu Anadolu Kalkınma Ajansı (KUDAKA) | TRA1 | Erzurum, Erzincan, Bayburt
Serhat Kalkınma Ajansı (SERKA) | TRA2 | Ağrı, Kars, Iğdır, Ardahan
Fırat Kalkınma Ajansı (FKA) | TRB1 | Malatya, Elazığ, Bingöl, Tunceli
Doğu Anadolu Kalkınma Ajansı (DAKA) | TRB2 | Van, Muş, Bitlis, Hakkari
İpekyolu Kalkınma Ajansı (İKA) | TRC1 | Gaziantep, Adıyaman, Kilis
Karacadağ Kalkınma Ajansı | TRC2 | Şanlıurfa, Diyarbakır
Dicle Kalkınma Ajansı (DİKA) | TRC3 | Mardin, Batman, Şırnak, Siirt`;

describe('REGIONAL_PROGRAM_SEED', () => {
  test('is the card table row by row: name, short name, code, provinces', () => {
    const rows = REGIONAL_PROGRAM_SEED.map(
      (a) => `${a.nameTr}${a.abbreviation === null ? '' : ` (${a.abbreviation})`} | ${a.nuts2Code} | ${a.provinces.join(', ')}`
    );
    expect(rows).toEqual(CARD_TABLE.split('\n'));
  });
  test('an agency without a short name carries null, not an invented one', () => {
    expect(REGIONAL_PROGRAM_SEED.filter((a) => a.abbreviation === null).map((a) => a.agencyKey)).toEqual(['zafer', 'karacadag']);
  });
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
      if (a.officialUrl === null) expect(a.published).toBe(false);
      else expect(isVerifiedStatus(a.verifiedHttpStatus ?? 0)).toBe(true);
      if (a.officialUrl !== null) expect(validateOfficialUrl(a.officialUrl)).toBe(a.officialUrl);
      if (a.published) {
        const verified = a.verifiedAt === null ? null : new Date(a.verifiedAt);
        expect(canPublish({ officialUrl: a.officialUrl, lastVerifiedAt: verified })).toBe(true);
      }
    }
  });
});
