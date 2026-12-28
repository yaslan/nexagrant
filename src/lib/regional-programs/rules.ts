import type { BulkRoutePreview } from '@/core/contracts/regional-programs';

/**
 * NG-635 — saf kurallar (veritabanı yok, birim testle korunur). Veritabanı aynı kuralları CHECK ile de
 * uygular; burası hatayı işlemden önce, anlamlı kodla döndürmek içindir.
 */

/** Bir bağlantı yalnız HTTP 200 ile saklanır. Başka durum = doğrulanmadı, ajans yayında değil. */
export const VERIFIED_HTTP_STATUS = 200;

/** https bağlantısı; başka şema, kullanıcı bilgisi içeren ya da boş adres reddedilir. Normalleştirilmiş adres döner. */
export function validateOfficialUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.hostname.length === 0) return null;
  return url.href;
}

/** Yayın için: bağlantı VE son doğrulama tarihi dolu olmalı. */
export function canPublish(link: { officialUrl: string | null; lastVerifiedAt: Date | null }): boolean {
  return link.officialUrl !== null && link.officialUrl.length > 0 && link.lastVerifiedAt !== null;
}

export function isVerifiedStatus(status: number): boolean {
  return status === VERIFIED_HTTP_STATUS;
}

/** İki önizleme aynı mı? Sıra önemsiz; il, hedef ve durum karşılaştırılır (NG-637 Ö-2). */
export function samePreview(a: BulkRoutePreview, b: BulkRoutePreview): boolean {
  const norm = (p: BulkRoutePreview) =>
    JSON.stringify({
      empty: [...p.empty].sort(),
      alreadyRouted: p.alreadyRouted
        .map((r) => ({ province: r.province, tenantId: r.tenantId, same: r.same }))
        .sort((x, y) => (x.province < y.province ? -1 : x.province > y.province ? 1 : 0)),
    });
  return norm(a) === norm(b);
}

export interface ActiveRouteRef {
  province: string;
  tenantId: string;
}

export interface BulkRoutePlan {
  preview: BulkRoutePreview;
  /** Yazılacak iller. `fromTenantId` yalnız üzerine yazılan (aktif) yönlendirmenin hedefidir. */
  writes: Array<{ province: string; fromTenantId: string | null }>;
}

/**
 * Toplu eşlemenin planı. Aktif yönlendirmesi olmayan iller her zaman doldurulur. Aktif olanlar yalnız
 * `overwrite` açıkken ve hedef farklıysa değişir; aynı hedefli olanlar hiçbir zaman yazılmaz.
 * `provinces` ajansın illeri (il adları TR_PROVINCES yazımıyla), `active` yalnız bu illerin aktif satırları.
 */
export function planBulkRoute(
  provinces: readonly string[],
  active: readonly ActiveRouteRef[],
  targetTenantId: string,
  overwrite: boolean
): BulkRoutePlan {
  const byProvince = new Map(active.map((a) => [a.province, a.tenantId]));
  const empty: string[] = [];
  const alreadyRouted: BulkRoutePreview['alreadyRouted'] = [];
  const writes: BulkRoutePlan['writes'] = [];
  for (const province of [...provinces].sort((a, b) => a.localeCompare(b, 'tr'))) {
    const current = byProvince.get(province);
    if (current === undefined) {
      empty.push(province);
      writes.push({ province, fromTenantId: null });
      continue;
    }
    const same = current === targetTenantId;
    alreadyRouted.push({ province, tenantId: current, same });
    if (overwrite && !same) writes.push({ province, fromTenantId: current });
  }
  return { preview: { empty, alreadyRouted }, writes };
}

/**
 * Prisma reports a deadlock (Postgres 40P01) or a serialization conflict as P2034 "write conflict or deadlock".
 * The transaction is rolled back, so nothing was written; it is a concurrent change (NG-637 N-2, measured:
 * code P2034, driverAdapterError.cause.originalCode 40P01, kind TransactionWriteConflict).
 *
 * A deadlock inside a raw query (lockTenantRows, `$queryRaw`) is P2010 "Raw query failed", with the same
 * 40P01 in the same place (NG-637 D-1, measured: code P2010, driverAdapterError.cause.originalCode 40P01).
 * Any other P2010 (connection, privilege, check) is not a concurrent change.
 */
export function isWriteConflict(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'P2034') return true;
  return code === 'P2010' && adapterOriginalCode(err) === '40P01';
}

function adapterOriginalCode(err: object): unknown {
  const meta = (err as { meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } } }).meta;
  return meta?.driverAdapterError?.cause?.originalCode;
}
