# NG-601 — rls:verify sayım/snapshot yanlış kırmızısı + paket (NG-600, NG-604, NG-597, NG-598, NG-592, NG-593)

**Ajan:** dev-gnd · **Dal:** `task/ng-601-rls-guvenilirlik` (dev'den) · **Durum:** KISMİ — push ve PR yok (tam `pnpm gate` henüz koşmadı)

## Ne yapıldı

| Kart | Durum | Not |
|---|---|---|
| NG-601 | Kod tamam, doğrulandı | `scripts/check-rls-live.ts`: sayım sonrası seçim, aynı ortak snapshot içinde yeniden yapılıyor (`repick`). Kapı hâlâ kırmızı verir (gerçek RLS kapalıyken). |
| NG-598 | Kod tamam, birim + gerçek repo yeşil | Tarayıcı bitiş durumunu döndürüyor; açık string/template/blok yorumla biten dosya `BLIND` bulgusu alıyor (fail-closed). Regex literal'leri (`/"/g`, `/[",;]/`) okunuyor. |
| NG-600 | YAPILMADI | İki dosyanın paralel koşumu 10/10 yeşil çıktı; kırmızı yeniden üretilmedi. Kök neden doğrulanmadı. |
| NG-604 | YAPILMADI | |
| NG-597 | YAPILMADI | |
| NG-592 | YAPILMADI | |
| NG-593 | YAPILMADI | |

## Kanıt (ham çıktı özeti)

- NG-601 paralel koşum (`rls-verify-null-tenant-race`, `positive-read-race`, `tenant-race`, `sample-race`): 4/4 geçti (RC=0).
- NG-601 mutasyon: `scripts/check-rls-live.ts` HEAD sürümüne döndürülünce `rls-verify-sample-race` kırmızı (MUT_RC=1); geri alınınca yeşil.
- RLS kapatma: `ALTER TABLE "AuditEvent" DISABLE ROW LEVEL SECURITY` → `pnpm rls:verify` exit 1, "KİRACI İZOLASYONU EKSİK … RLS kapalı: AuditEvent". RLS geri açılınca exit 0.
- NG-598 birim: `pnpm exec vitest run tests/tenant-bypass-scan.test.ts` → **76/76 geçti** (UNIT_RC=0). Yeni: P4 (gerçek açık tırnak → kör nokta), regex-tırnak, bölme ayrımı, JSX `</p>`.
- NG-598 gerçek repo: `pnpm rls:bypass-check` → **exit 0**; "100 call site(s) … baseline records 100".
- Ara bulgu: regex okuması eklenmeden gerçek repoda 13 dosya `BLIND` veriyordu (`csv-cell.ts`, `content-disposition.ts`, …); bu bir yanlış alarm değil, tarayıcının gerçekten regex'i string saydığını gösterdi. Regex okuması eklenince temizlendi.
- `pnpm typecheck` → exit 0. ESLint (değişen dosyalar) → 0 hata (bir kullanılmayan import uyarısı düzeltildi).

## Değişen dosyalar

- `scripts/check-rls-live.ts` (NG-601)
- `tests/rls-verify-sample-race.live.test.ts` (yeni, NG-601)
- `scripts/tenant-bypass-scan.ts` (NG-598: `blankScan`, `blindSpot`, `regexAllowedAt`, `BLIND`)
- `scripts/check-tenant-bypass.ts` (NG-598: `BLIND` başlık ve çözüm metni)
- `tests/tenant-bypass-scan.test.ts` (NG-598 testleri)

Commit'ler: `31873ca6` (NG-601), `88c99113` (NG-598). Yerel; push edilmedi.

## Riskler

- Tam `pnpm gate` (e2e dahil) koşmadı; kurala göre push yok.
- NG-598 regex sezgisi: `)`/`]` sonrası `/` bölme sayılır; `<`/`>` sonrası regex sayılmaz. Bu iki sınır birim testlerinde sabitlendi ama her JS/TS yapısını kapsamaz. Regex satır sonunda kapanmazsa durum koda döner (kör nokta değil, kabul edilen yön).
- NG-601: 2c mühürlü-kapı kontrolü artık içeride yeniden seçiyor; eski `populated[0]` kullanımı forged-scope döngüsünde duruyor (bilinçli bırakıldı).

## Açık sorular

- NG-600 kırmızısını üretmek için hangi test dosyası çiftinin/lock'unun kullanıldığı (tam test koşumu log'u `/home/aslan/ng601-fulltest.log`) sonuçları henüz incelenmedi.
- NG-598 ve NG-601'i ayrı PR'lar olarak mı açmak (dal bölme) yoksa tek PR mı — şu an aynı dalda iki commit.

## Sonraki adım

1. NG-600 kök nedeni (tam test log'u + paralel çift) → red kanıtı → düzelt → N=10 döngü.
2. NG-604, NG-597, NG-592, NG-593 (her biri kendi mutasyon kanıtıyla).
3. `pnpm gate` (E2E_PORT ayrı, mailpit) tam yeşil → push → PR (dev'e, merge yok).
