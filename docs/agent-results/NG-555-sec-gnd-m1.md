---
görev: NG-555
kod: NG-555
ajan: sec-gnd
hüküm: geçti (Ö-5 kapatıldı: M1 kapısı eklendi; kırmızı→yeşil kanıtlı; push kuyruğunda)
tip: fix (güvenlik / modül kapısı)
platform: Linux (WSL Ubuntu-24.04). Değişen kod platforma bağlı değil (HTTP route + modül kapısı); Windows/mac'te de aynı davranış beklenir. Bu oturumda Windows/mac'te koşulmadı.
---

# NG-555 (Ö-5) — /api/outreach/first-message M1 modül kapısı

## Ne yapıldı

- Ö-5 kapsamında `POST /api/outreach/first-message` (gerçek SMTP ile e-posta gönderen uç nokta) yalnızca rol kontrolü yapıyordu; modül kapısı yoktu. Patronun K-0016 kararı (A): uç nokta **M1** modülüne aittir ve M1 kapalıyken çalışmamalı.
- `src/app/api/outreach/first-message/route.ts`: rol kontrolünden sonra, gövde ayrıştırma / yapılandırma kontrolü / gönderimden önce `assertModuleWrite('M1')` çağrılır. Tek kaynak `src/lib/modules/access.ts`; mantık kopyalanmadı.
- Hata yanıtı: `ModuleAccessError` → `403 { success:false, reason, module }`. Biçim, route'un kendi 403 deseniyle (`{ success:false, reason }`, ör. `forbidden_role`, `disabled`) tutarlıdır. `src/lib/calls/call-detail-api.ts:147` ise `{ error:'forbidden', code, module }` döner: aynı biçim DEĞİL (NG-555 fix1, Ö-3 düzeltmesi; önceki "aynı biçim" iddiası yanlıştı). `assertModuleWrite` salt-okunur plan (Discover) için de `READ_ONLY_PLAN` döner; bu da 403 alır.
- `tests/first-message-route.test.ts`: `@/lib/modules/access` mock'u (durum: open / off / read-only) ve 3 yeni senaryo eklendi.
- Ö-6 (`m8-outreach-steps`) ve Ö-4 (consortium/m8 aksiyonları) bu rapor kapsamında değiştirilmedi. Ö-4 aksiyonları için kapılar önceki commit `37c10aa6` ile branch'te zaten var; bu oturumda yeniden doğrulanmadı (tam unit suite'te geçti).

## Kanıt

### 1) Kırmızı (gate eklenmeden önce)

`pnpm exec vitest run tests/first-message-route.test.ts` — gate yokken:

```
 ✓ ... (14 mevcut test geçti)
 FAIL ... > M1 module gate (NG-555 Ö-5) > M1 OFF → 403 MODULE_OFF, and no mail is sent
AssertionError: expected 200 to be 403 // Object.is equality
 FAIL ... > M1 module gate (NG-555 Ö-5) > M1 read-only plan (Discover) → 403 READ_ONLY_PLAN, and no mail is sent
AssertionError: expected 200 to be 403 // Object.is equality
 Tests  2 failed | 14 passed (16)
```

Kapı yokken M1 kapalı bir kiracıdan gelen istek 200 dönüyor ve `sendFirstMessage` çağrılıyordu. Açık-M1 testi (200) gate yokken de geçer (beklenen: davranış değişmez).

### 2) Yeşil (gate eklendikten sonra)

`pnpm exec vitest run tests/first-message-route.test.ts`:

```
 ✓ tests/first-message-route.test.ts (16 tests) 11ms
 Test Files  1 passed (1)
      Tests  16 passed (16)
```

### 3) Lint / typecheck

```
pnpm lint      → EXIT=0
pnpm typecheck → EXIT=0
```

### 4) Tam unit suite

`pnpm test` (`~/ng555-unit.log`, `UNIT_EXIT=0`):

```
 Test Files  796 passed | 4 skipped (800)
      Tests  11072 passed | 76 skipped (11148)
UNIT_EXIT=0
```

### 5) Gate (`pnpm gate`) — henüz koşulmadı

Pre-push kancası tam `pnpm gate` koşar. Eski push süreci (pgid 4079435) gate sırası #4'te bekliyordu (~160 dk) ve kullanıcı brief'i gereği durduruldu; yeni push, gate kuyruğunda bekleyecek. Sonuç gelmeden "gate yeşil" denmez.

## Mutasyon notu

Gate eklenmeden önceki kırmızı koşu (1) mutasyon-eşdeğeridir: kapı yokken iki M1 kapalı senaryo kırmızı, gate eklenince yeşil. Ayrı bir "kapıyı kaldır" koşusu yapılmadı.

## Değişen dosyalar

- `src/app/api/outreach/first-message/route.ts` (+13)
- `tests/first-message-route.test.ts` (+52/-1)
- `docs/agent-results/NG-555-sec-gnd-m1.md` (bu rapor)

## Riskler

- Tam `pnpm gate` (DB, e2e, rls:verify) bu oturumda koşulmadı; yalnızca unit + lint + typecheck. Push kancası koşturacak.
- Gate kuyruğu uzun (~160 dk). Kuyrukta başka iş bitmeden push tamamlanmayacak.
- `assertModuleWrite` `checkModuleAccess` üzerinden `auth()` ve `getEntitlements` okur; canlı DB olmadan route'un gerçek kapıyı kullandığı yalnız mock ile kanıtlandı (canlı kanıt gate'te).

## Açık sorular

- Ö-6 (`m8-outreach-steps` job'ı tenant ModuleState'ine bakıyor mu) ayrı karar olarak bekliyor (brief: dokunma).

## Sonraki adım

1. Commit (yalnız üç dosya), timeout'suz push (`setsid nohup` betiği, `PUSH_EXIT`), `git ls-remote` ile doğrulama.
2. Yeşilse dev'e TASLAK PR aç veya mevcut PR'ı güncelle. Merge etme.
