/**
 * NG-635 SÖZLEŞME (sabit): bölgesel program (kalkınma ajansı) kaydı ve il eşlemesi.
 * 2/4 (be-gnd) ve 3/4 (fe-gnd) bu tipleri ve işlev imzalarını kullanır. Sonradan değiştirilmez;
 * zorunlu bir değişiklik olursa rapora yazılır.
 *
 * Kurallar (veritabanı da uygular):
 * - Bir il EN FAZLA bir ajansa bağlıdır (`RegionalProgramProvince.province` UNIQUE).
 * - `published = true` ise `officialUrl` ve `lastVerifiedAt` boş olamaz (CHECK).
 * - Platform verisidir: yalnız `platform-admin` kapsamında okunur/yazılır (system_scope).
 * - Herkese açık sayfa `RegionalProgramRow` OKUMAZ. Tek okuma yolu `listPublishedRegionalPrograms()`
 *   (`PublishedRegionalProgram`): yalnız yayındaki ajanslar, iç alanlar olmadan.
 * - İl ekleme/çıkarma da ajansın `updatedBy`/`updatedAt` alanlarını aynı işlemde günceller.
 */

/** Denetim kaydı türleri (AuditEvent.type). Her değişiklik işlemiyle birlikte yazılır. */
export const REGIONAL_PROGRAM_AUDIT = {
  linkChanged: 'regional-program.link.changed',
  publishedChanged: 'regional-program.published.changed',
  provinceAdded: 'regional-program.province.added',
  provinceRemoved: 'regional-program.province.removed',
} as const;

/** Okuma satırı: ajans + bağlı iller (il adları TR_PROVINCES yazımıyla). */
export interface RegionalProgramRow {
  id: string;
  agencyKey: string;
  nameTr: string;
  nameEn: string;
  /** Ajansın kendi kullandığı kısaltma; yoksa null (Zafer, Karacadağ). Ekranda null ise `nameTr` gösterilir. */
  abbreviation: string | null;
  /** TR Düzey 2 bölge kodu, örn. `TR71`. Benzersiz. */
  nuts2Code: string;
  /** Resmî destekler sayfası (https). Yayında ise dolu. */
  officialUrl: string | null;
  /** Son doğrulama tarihi (UTC). Yayında ise dolu. */
  lastVerifiedAt: Date | null;
  /** Son doğrulamada görülen HTTP durumu (200 beklenir). */
  verifiedHttpStatus: number | null;
  verificationNote: string | null;
  published: boolean;
  updatedBy: string | null;
  updatedAt: Date;
  provinces: string[];
}

/**
 * Herkese açık okuma satırı (sunucudaki karne sayfası). Yalnız `published = true` ajanslar gelir.
 * Alan kümesi veritabanı görünümünün (`"PublishedRegionalProgram"`) sütunlarıdır; iç alanlar
 * (`id`, `updatedBy`, `updatedAt`, `verificationNote`, `verifiedHttpStatus`) görünümde yoktur.
 */
export interface PublishedRegionalProgram {
  agencyKey: string;
  nameTr: string;
  nameEn: string;
  /** Kısaltması olmayan ajansta null. */
  abbreviation: string | null;
  nuts2Code: string;
  /** Resmî destekler sayfası (https). */
  officialUrl: string;
  /** Son doğrulama tarihi (UTC). */
  lastVerifiedAt: Date;
  /** Bağlı iller, TR_PROVINCES yazımıyla. İl → ajans araması bu listeden yapılır. */
  provinces: string[];
}

export type RegionalProgramError =
  | 'program_not_found'
  | 'province_invalid'
  | 'province_already_mapped'
  | 'province_not_mapped'
  | 'invalid_url'
  | 'not_verified'
  | 'tenant_not_found'
  | 'tenant_ineligible'
  /**
   * NG-635 (Ö-1/Ö-2, NG-638): başka bir değişiklik aynı kaydı araya girerek değiştirdi (örn. toplu
   * yönlendirmenin okuduğu yönlendirme kapandı ya da il bir başka kiracıya eklendi). İşlemin tamamı
   * geri alınır; yazılmış bir şey kalmaz. Yeniden deneyin. NG-637 metni bu kodu ekler.
   */
  | 'concurrent_change';

export type RegionalProgramResult<T> = { ok: true; value: T } | { ok: false; error: RegionalProgramError; programId?: string };

export interface AddProvinceInput {
  programId: string;
  province: string;
}

/** Çıkarma yalnız `programId` ajansının eşlemesini siler; il başka ajansa geçmişse `province_not_mapped` (NG-637 E-1). */
export interface RemoveProvinceInput {
  programId: string;
  province: string;
}

/**
 * NG-650: the stored link values the admin's screen showed when the form was drawn. The save applies only if the
 * row still holds them; otherwise nothing is written (`concurrent_change`). `lastVerifiedAt` is an ISO string or null.
 */
export interface LinkExpectation {
  officialUrl: string | null;
  lastVerifiedAt: string | null;
  verificationNote: string | null;
}

export interface SetLinkInput {
  programId: string;
  officialUrl: string;
  verifiedAt: Date;
  verifiedHttpStatus: number;
  /** Verilmezse (undefined) mevcut not korunur; null bilerek siler (NG-637 Ö-1). */
  verificationNote?: string | null;
  expected: LinkExpectation;
}

export interface SetPublishedInput {
  programId: string;
  published: boolean;
}

/**
 * Toplu lead eşlemesi: bir ajansın illerini hedef kiracıya bağlar.
 * `apply = false` yalnız önizleme döndürür. `overwrite = false` (varsayılan) yalnız aktif
 * yönlendirmesi OLMAYAN illeri doldurur; aktif olanı değiştirmek açık bir seçimdir.
 */
export interface BulkRouteInput {
  programId: string;
  targetTenantId: string;
  overwrite: boolean;
  apply: boolean;
  /**
   * Onaylanan önizleme (NG-637 Ö-2). `apply = true` için zorunludur (eylem katmanı denetler). Sunucu planı
   * işlem içinde yeniden hesaplar; farklıysa hiçbir şey yazmadan `concurrent_change` döner. Yazılacak plan
   * yine sunucunundur; bu alan yalnız karşılaştırmada kullanılır.
   */
  expected?: BulkRoutePreview;
}

export interface BulkRoutePreview {
  /** Aktif yönlendirmesi olmayan iller (doldurulacak). */
  empty: string[];
  /** Zaten aktif yönlendirmesi olan iller ve hedefleri (`same` = hedef kiracı aynı). */
  alreadyRouted: Array<{ province: string; tenantId: string; same: boolean }>;
}

export interface BulkRouteResult {
  preview: BulkRoutePreview;
  /** Yazılan yönlendirme sayısı (önizlemede 0). */
  applied: number;
}
