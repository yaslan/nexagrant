/**
 * NG-637 — yönetici girdisinin saf doğrulaması (veritabanı yok, birim testle korunur).
 * Gelecek tarih store'da reddedilmez; burada, sunucu eyleminde reddedilir.
 */

export type VerifiedDateResult = { ok: true; date: Date } | { ok: false; error: 'invalid_date' | 'future_date' };

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * `YYYY-MM-DD` (UTC gün) doğrular. Takvimde olmayan gün (2026-02-31) geçersizdir. Bugünün UTC gününden
 * sonraki gün gelecektir ve reddedilir; bugün kabul edilir.
 */
export function parseVerifiedDate(raw: string, now: Date = new Date()): VerifiedDateResult {
  const m = DATE_RE.exec(raw);
  if (!m) return { ok: false, error: 'invalid_date' };
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return { ok: false, error: 'invalid_date' };
  }
  const startOfTodayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (date.getTime() > startOfTodayUtc) return { ok: false, error: 'future_date' };
  return { ok: true, date };
}

/** Ekrandaki kısaltma: kısaltması yoksa (Zafer, Karacadağ) tam ad. Boş ya da "null" metni asla göstermez. */
export function agencyLabel(p: { abbreviation: string | null; nameTr: string }): string {
  const abbr = p.abbreviation?.trim();
  return abbr && abbr.length > 0 ? abbr : p.nameTr;
}
