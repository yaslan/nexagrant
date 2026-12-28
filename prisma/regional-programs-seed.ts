// NG-635: 26 kalkınma ajansı + 81 il tohumu. Ayrı dosya: prisma/seed.ts yalnız `seedRegionalPrograms` çağırır.
//
// Kaynaklar (okuma tarihi 2026-12-28):
// - İl → TR Düzey 2 bölgesi: GEKA, "The Nomenclature of Territorial Units for Statistics"
//   https://geka.gov.tr/en/page/the-nomenclature-of-territorial-units-for-statistics (26 bölge, 81 il)
// - Ajans adları ve kısaltmaları: ka.gov.tr/kalkinma-ajanslari (26 kayıt) ve Vikipedi (TR)
//   "Kalkınma Ajansları Genel Müdürlüğü" tablosu (ajans → il eşlemesi, iki kaynak tutarlı).
// - Destekler sayfası: her ajansın kendi sitesindeki GENEL destekler sayfası (tek program ilanı, mevzuat
//   ya da doküman sayfası değil). 26 sayfa 28.12.2026'da açıldı; HTTP 200 + başlık + içerik kontrol edildi.
//   Ham sonuç: NG-635 raporu. Genel destekler sayfası bulunamayan ajans null + yayında değil yazılır.
// İngilizce ajans adları çeviridir (resmî İngilizce kaynak bulunamadı); TR adı esastır.
//
// Yeniden koşma: yalnız eksik AJANS eklenir (illeriyle, tek işlemde). Var olan ajansa hiç dokunulmaz:
// yöneticinin çıkardığı il geri gelmez, başka ajansa taşıdığı il yerinde kalır.

import type { PrismaClient } from '@prisma/client';

export interface SeedAgency {
  agencyKey: string;
  nameTr: string;
  nameEn: string;
  /** Ajansın kendi kısaltması; yoksa null (uydurulmaz). */
  abbreviation: string | null;
  nuts2Code: string;
  /** Doğrulanmış destekler sayfası; doğrulanamadıysa null (yayında değil). */
  officialUrl: string | null;
  /** Doğrulama tarihi (ISO); doğrulanamadıysa null. */
  verifiedAt: string | null;
  verifiedHttpStatus: number | null;
  verificationNote: string | null;
  published: boolean;
  provinces: readonly string[];
}

const VERIFIED = '2026-12-28T00:00:00.000Z';

export const REGIONAL_PROGRAM_SEED: readonly SeedAgency[] = [
  { agencyKey: 'istka', nameTr: 'İstanbul Kalkınma Ajansı', nameEn: 'Istanbul Development Agency', abbreviation: 'İSTKA', nuts2Code: 'TR10', officialUrl: 'https://istka.org.tr/destek-turleri', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destek Türleri sayfası', published: true, provinces: ['İstanbul'] },
  { agencyKey: 'trakya', nameTr: 'Trakya Kalkınma Ajansı', nameEn: 'Thrace Development Agency', abbreviation: 'TRAKYAKA', nuts2Code: 'TR21', officialUrl: 'https://www.trakyaka.org.tr/tr/33555/Acik-Olan-Destek-Programlari', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Açık olan destek programları', published: true, provinces: ['Tekirdağ', 'Edirne', 'Kırklareli'] },
  { agencyKey: 'gmka', nameTr: 'Güney Marmara Kalkınma Ajansı', nameEn: 'South Marmara Development Agency', abbreviation: 'GMKA', nuts2Code: 'TR22', officialUrl: 'https://www.gmka.gov.tr/ajans-destek-turleri', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Ajans destek türleri sayfası', published: true, provinces: ['Balıkesir', 'Çanakkale'] },
  { agencyKey: 'izka', nameTr: 'İzmir Kalkınma Ajansı', nameEn: 'Izmir Development Agency', abbreviation: 'İZKA', nuts2Code: 'TR31', officialUrl: 'https://izka.org.tr/destekler/', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destekler sayfası', published: true, provinces: ['İzmir'] },
  { agencyKey: 'geka', nameTr: 'Güney Ege Kalkınma Ajansı', nameEn: 'Southern Aegean Development Agency', abbreviation: 'GEKA', nuts2Code: 'TR32', officialUrl: 'https://geka.gov.tr/tr/basvurusu-devam-eden-destekler', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Başvurusu devam eden destekler', published: true, provinces: ['Aydın', 'Denizli', 'Muğla'] },
  { agencyKey: 'zafer', nameTr: 'Zafer Kalkınma Ajansı', nameEn: 'Zafer Development Agency', abbreviation: null, nuts2Code: 'TR33', officialUrl: 'https://zafer.gov.tr/destekler', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destek programları listesi', published: true, provinces: ['Manisa', 'Afyonkarahisar', 'Kütahya', 'Uşak'] },
  { agencyKey: 'bebka', nameTr: 'Bursa Eskişehir Bilecik Kalkınma Ajansı', nameEn: 'Bursa Eskisehir Bilecik Development Agency', abbreviation: 'BEBKA', nuts2Code: 'TR41', officialUrl: 'https://bebka.org.tr/acik-destek-programlari/', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Açık destek programları', published: true, provinces: ['Bursa', 'Eskişehir', 'Bilecik'] },
  { agencyKey: 'marka', nameTr: 'Doğu Marmara Kalkınma Ajansı', nameEn: 'East Marmara Development Agency', abbreviation: 'MARKA', nuts2Code: 'TR42', officialUrl: 'https://marka.org.tr/ajans-destekleri-hakkinda/', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Ajans destekleri hakkında sayfası', published: true, provinces: ['Kocaeli', 'Sakarya', 'Düzce', 'Bolu', 'Yalova'] },
  { agencyKey: 'ankara', nameTr: 'Ankara Kalkınma Ajansı', nameEn: 'Ankara Development Agency', abbreviation: 'ANKARAKA', nuts2Code: 'TR51', officialUrl: 'https://ankaraka.org.tr/destekler', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destekler sayfası', published: true, provinces: ['Ankara'] },
  { agencyKey: 'mevka', nameTr: 'Mevlana Kalkınma Ajansı', nameEn: 'Mevlana Development Agency', abbreviation: 'MEVKA', nuts2Code: 'TR52', officialUrl: 'https://www.mevka.org.tr/tr/destekler', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destekler sayfası', published: true, provinces: ['Konya', 'Karaman'] },
  { agencyKey: 'baka', nameTr: 'Batı Akdeniz Kalkınma Ajansı', nameEn: 'Western Mediterranean Development Agency', abbreviation: 'BAKA', nuts2Code: 'TR61', officialUrl: 'https://baka.gov.tr/destek-programlari', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destek programları sayfası', published: true, provinces: ['Antalya', 'Isparta', 'Burdur'] },
  { agencyKey: 'cukurova', nameTr: 'Çukurova Kalkınma Ajansı', nameEn: 'Cukurova Development Agency', abbreviation: 'ÇKA', nuts2Code: 'TR62', officialUrl: 'https://www.cka.org.tr/tr/guncel-destekler', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Güncel destekler listesi', published: true, provinces: ['Adana', 'Mersin'] },
  { agencyKey: 'dogaka', nameTr: 'Doğu Akdeniz Kalkınma Ajansı', nameEn: 'Eastern Mediterranean Development Agency', abbreviation: 'DOĞAKA', nuts2Code: 'TR63', officialUrl: 'https://www.dogaka.gov.tr/destekler', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destekler sayfası (dogaka.org.tr → dogaka.gov.tr yönlendirmesi)', published: true, provinces: ['Hatay', 'Kahramanmaraş', 'Osmaniye'] },
  { agencyKey: 'ahiler', nameTr: 'Ahiler Kalkınma Ajansı', nameEn: 'Ahiler Development Agency', abbreviation: 'AHİKA', nuts2Code: 'TR71', officialUrl: 'https://www.ahika.gov.tr/destekler/destek-programlari', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destek programları sayfası', published: true, provinces: ['Kırıkkale', 'Aksaray', 'Niğde', 'Nevşehir', 'Kırşehir'] },
  { agencyKey: 'oran', nameTr: 'Orta Anadolu Kalkınma Ajansı', nameEn: 'Central Anatolia Development Agency', abbreviation: 'ORAN', nuts2Code: 'TR72', officialUrl: 'https://www.oran.org.tr/tr/destekler', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destekler sayfası', published: true, provinces: ['Kayseri', 'Sivas', 'Yozgat'] },
  { agencyKey: 'bakka', nameTr: 'Batı Karadeniz Kalkınma Ajansı', nameEn: 'Western Black Sea Development Agency', abbreviation: 'BAKKA', nuts2Code: 'TR81', officialUrl: 'https://bakka.gov.tr/destekler/acik-destek-programlari', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Açık destek programları', published: true, provinces: ['Zonguldak', 'Karabük', 'Bartın'] },
  { agencyKey: 'kuzka', nameTr: 'Kuzey Anadolu Kalkınma Ajansı', nameEn: 'Northern Anatolia Development Agency', abbreviation: 'KUZKA', nuts2Code: 'TR82', officialUrl: 'https://www.kuzka.gov.tr/page/mali-destekler-304', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Mali destekler sayfası', published: true, provinces: ['Kastamonu', 'Çankırı', 'Sinop'] },
  { agencyKey: 'oka', nameTr: 'Orta Karadeniz Kalkınma Ajansı', nameEn: 'Central Black Sea Development Agency', abbreviation: 'OKA', nuts2Code: 'TR83', officialUrl: 'https://oka.gov.tr/destekler', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destekler sayfası', published: true, provinces: ['Samsun', 'Tokat', 'Çorum', 'Amasya'] },
  { agencyKey: 'doka', nameTr: 'Doğu Karadeniz Kalkınma Ajansı', nameEn: 'Eastern Black Sea Development Agency', abbreviation: 'DOKA', nuts2Code: 'TR90', officialUrl: 'https://doka.org.tr/destekler.php', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destekler sayfası', published: true, provinces: ['Trabzon', 'Ordu', 'Giresun', 'Rize', 'Artvin', 'Gümüşhane'] },
  { agencyKey: 'kudaka', nameTr: 'Kuzeydoğu Anadolu Kalkınma Ajansı', nameEn: 'Northeast Anatolia Development Agency', abbreviation: 'KUDAKA', nuts2Code: 'TRA1', officialUrl: 'https://kudaka.gov.tr/destekler/acik-destek-programlari', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Açık destek programları', published: true, provinces: ['Erzurum', 'Erzincan', 'Bayburt'] },
  { agencyKey: 'serka', nameTr: 'Serhat Kalkınma Ajansı', nameEn: 'Serhat Development Agency', abbreviation: 'SERKA', nuts2Code: 'TRA2', officialUrl: 'https://www.serka.gov.tr/destekler/', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destekler sayfası', published: true, provinces: ['Ağrı', 'Kars', 'Iğdır', 'Ardahan'] },
  { agencyKey: 'fka', nameTr: 'Fırat Kalkınma Ajansı', nameEn: 'Firat Development Agency', abbreviation: 'FKA', nuts2Code: 'TRB1', officialUrl: 'https://fka.gov.tr/mali-destekler-detayi-1463574099720', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Mali destekler sayfası', published: true, provinces: ['Malatya', 'Elazığ', 'Bingöl', 'Tunceli'] },
  { agencyKey: 'daka', nameTr: 'Doğu Anadolu Kalkınma Ajansı', nameEn: 'Eastern Anatolia Development Agency', abbreviation: 'DAKA', nuts2Code: 'TRB2', officialUrl: 'https://www.daka.org.tr/destekturleri', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destek türleri sayfası', published: true, provinces: ['Van', 'Muş', 'Bitlis', 'Hakkari'] },
  { agencyKey: 'ipekyolu', nameTr: 'İpekyolu Kalkınma Ajansı', nameEn: 'Ipekyolu Development Agency', abbreviation: 'İKA', nuts2Code: 'TRC1', officialUrl: 'https://ika.org.tr/destekler', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destekler sayfası', published: true, provinces: ['Gaziantep', 'Adıyaman', 'Kilis'] },
  { agencyKey: 'karacadag', nameTr: 'Karacadağ Kalkınma Ajansı', nameEn: 'Karacadag Development Agency', abbreviation: null, nuts2Code: 'TRC2', officialUrl: 'https://www.karacadag.gov.tr/destekler/', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destekler sayfası', published: true, provinces: ['Şanlıurfa', 'Diyarbakır'] },
  { agencyKey: 'dika', nameTr: 'Dicle Kalkınma Ajansı', nameEn: 'Dicle Development Agency', abbreviation: 'DİKA', nuts2Code: 'TRC3', officialUrl: 'https://www.dika.org.tr/destekler', verifiedAt: VERIFIED, verifiedHttpStatus: 200, verificationNote: 'Destekler sayfası', published: true, provinces: ['Mardin', 'Batman', 'Şırnak', 'Siirt'] },
];

/**
 * Eksik ajansları illeriyle birlikte ekler; ajans + iller TEK işlemdir (yarıda kalan koşu ilsiz ajans
 * bırakmaz, sonraki koşu ajansı baştan ekler). Var olan ajansın (agencyKey) satırı ve illeri değişmez.
 * Yeni ajansın bir ili başka bir ajansa bağlıysa atlanır ve sayılır (yönetici taşımış olabilir).
 */
export async function seedRegionalPrograms(
  db: PrismaClient,
  agencies: readonly SeedAgency[] = REGIONAL_PROGRAM_SEED
): Promise<{ agenciesAdded: number; provincesAdded: number; provincesSkipped: number }> {
  const total = { agenciesAdded: 0, provincesAdded: 0, provincesSkipped: 0 };
  for (const a of agencies) {
    const added = await db.$transaction(async (tx) => {
      const existing = await tx.regionalProgram.findUnique({ where: { agencyKey: a.agencyKey }, select: { id: true } });
      if (existing) return null;
      const { id: programId } = await tx.regionalProgram.create({
        data: {
          agencyKey: a.agencyKey,
          nameTr: a.nameTr,
          nameEn: a.nameEn,
          abbreviation: a.abbreviation,
          nuts2Code: a.nuts2Code,
          officialUrl: a.officialUrl,
          lastVerifiedAt: a.verifiedAt ? new Date(a.verifiedAt) : null,
          verifiedHttpStatus: a.verifiedHttpStatus,
          verificationNote: a.verificationNote,
          published: a.published,
        },
        select: { id: true },
      });
      const taken = await tx.regionalProgramProvince.findMany({ where: { province: { in: [...a.provinces] } }, select: { province: true } });
      const mapped = new Set(taken.map((t) => t.province));
      const free = a.provinces.filter((province) => !mapped.has(province));
      await tx.regionalProgramProvince.createMany({ data: free.map((province) => ({ province, programId })) });
      return { provinces: free.length, skipped: mapped.size };
    });
    if (!added) continue;
    total.agenciesAdded += 1;
    total.provincesAdded += added.provinces;
    total.provincesSkipped += added.skipped;
  }
  return total;
}
