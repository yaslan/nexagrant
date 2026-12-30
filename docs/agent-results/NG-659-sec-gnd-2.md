# NG-659 — Origin denetiminin gerilemesi: düzeltme ve kanıtlar (sec-gnd, 2. tur)

**Kart:** TASK-MY80SEXQKZFF8 · **Kod:** NG-659 · **Dal:** task/ng-659 (worktree `~/alan/FONBRIDGE-worktrees/ng-659-b`)
**Commit:** `98b2f9a2` (6812332c'nin yeniden uygulanması) → **`9fb1f433`** (HEAD, düzeltme). Üst taban: `origin/dev` = `47fbdc6a`.
**Push / PR / tam `pnpm gate`:** yapılmadı (kart kapsamı dışı: bu iş kod + test + YEREL commit).

## Hüküm

- **Gerileme düzeltildi (kanıtlı).** Kendi Origin'imizle 10 MB üstü yükleme artık `bad_form` ile düşmüyor; Origin'siz istekle aynı yanıtı veriyor. Yabancı Origin 403 `FOREIGN_ORIGIN` alıyor.
- **Bellek tamponlaması kalktı (ölçüldü).** Eşzamanlı 10 istekte kendi Origin'li 25 MB gövdede RSS deltası 93 MB → 0–3 MB.
- **Oturumlu yazma 2xx döndürüyor (kanıtlı).** Kendi Origin'iyle `/api/feedback` → 201.
- **S3 (headless Chromium, M0 çapraz-port text/plain): KISMİ.** Düzeltmeli build'de 403 `FOREIGN_ORIGIN` ve sayaç 0 → 0 gözlendi. Aynı testin düzeltmesiz kontrolü tamamlanamadı: kontrol tenant'ı M0 kapısından (`PLAN_UPGRADE_REQUIRED`) geçemedi, bu yüzden "düzeltmesiz hâlde hak harcanıyor" iddiası **bu turda kanıtlanmadı**. Aşağıda "Yapılmayanlar".
- **DoD 1 (oturumlu yazma rotaları denetimden geçiyor):** 36 rota çağrıyı içeriyor, webhook/csp-report muaf. Ayrıntı tabloda.
- **DoD 3 (webhook, dış API etkilenmedi):** webhook'lar muaf ve kendi imzalarıyla korunuyor; test kapsamı kanıtlı.
- **Yerel test kapısı:** typecheck 0, lint 0 hata (9 uyarı, değiştirilmeyen dosyalarda, önceden var), tüm vitest paketi 914 dosya / 12709 test geçti (`--` ile son koşu, rebase sonrası).

## Ne değişti ve neden (çözüm seçimi)

Üç yol değerlendirildi:

1. **Proxy sınırını yükseltmek** (`experimental.proxyClientMaxBodySize`): reddedildi. Proxy her eşleşen istekte gövdeyi tamponlar; sınır yükseltmek amplifikasyonu doğrusal büyütür (10 MB → 26 MB ≈ 2,6×; ölçülmedi, doğrusal tahmin).
2. **Denetimi proxy'den çıkarıp her yazma rotasının başına koymak (seçildi).** Kural tek dosyada (`src/lib/request-origin.ts`, `refuseForeignOrigin(request)`); rotalarda yalnızca tek satırlık çağrı var. Bu, "rotalara kopyalanmaz" kuralından kısmi bir sapma: kural kopyalanmıyor, ama her rota çağrıyı yapmak zorunda. Bunu bir kapsam testi koruyor (`src/lib/request-origin-coverage.test.ts`): çağrısı olmayan bir yazma rotası testi kırar.
3. Negatif matcher: reddedildi (matcher statik analiz için literal olmalı; build-time origin gerektirir).

`src/proxy.ts` ve `src/lib/security-headers.test.ts` 3197bb70 hâline döndü; `src/proxy-origin.test.ts` silindi (proxy katmanını test ediyordu).

Kararın yan etkisi: `refuseForeignOrigin` URL'i çözemezse yöntemle karar veriyor (fail closed); Origin yoksa ne `env`'e ne URL'e dokunuyor.

## DoD 1 — oturumlu yazma rotaları (denetimden geçen)

Kaynak: `git grep 'refuseForeignOrigin('` ve her rotanın yetki çağrısı (kaynak okundu).

| Sınıf | Rota | Yetki |
|---|---|---|
| Platform admin | admin/blog/image, admin/cordis/import, admin/documents/upload, admin/topic-stats/import, admin/topic-stats/rescore | `requirePlatformAdminApi` |
| Oturum + tenant | billing/checkout, billing/portal, evidence/mock-upload, invitations, m0/open-calls/check, outreach/first-message, saved-searches, saved-searches/[id] | `requireTenantApi` |
| Oturum (auth()) | billing/quote, feedback, user/export, user/export-data, user/request-deletion (POST, DELETE), gdpr/delete | `auth()` (doğrudan veya action içinde) |
| Oturum + tenant (gate) | interreg-review/analyses, interreg-review/analyses/[id], …/documents, …/evaluate; org-readiness, opportunities/[id]/budget-shares, opportunities/[id]/internal-approval; topics/[identifier]/documents, topics/[identifier]/summary | `requireTenantApi` (m17 gate, records-api, call-detail-deps) |
| Oturum + takım yöneticisi | team/invitations/[id], team/members/[id] | `requireTeamManager` (+ withTenant) |
| İmzalı token (oturum yok) | email/opt-out, email/resubscribe, email/resubscribe-request | `verifyOptOutToken` / `verifyResubscribeToken` |
| Anonim (oturum yok) | cookie-consent, expert-preregistration | yok (ziyaretçi / ön kayıt formu) |
| **Muaf** | webhooks/stripe, webhooks/iyzico (imza), csp-report (opak origin) | — |
| API anahtarı / cron yazma rotası | **bulunamadı** (desen taraması: x-api-key, Bearer, CRON_SECRET, yazma rotası yok) | — |

**Açık karar (kapsam):** Anonim ve imzalı-token rotaları (cookie-consent, expert-preregistration, email/*) da yabancı Origin'de 403 alıyor. Bu, 6812332c'nin proxy kapsamıyla aynı; ama kart "oturumlu" rotaları istiyor. Yabancı sitelerden gömülü bir form varsa kırılır. Hangisinin istendiğini karar sahibi onaylamalı; ben kapsamı değiştirmedim.

## Ham kanıtlar

### K1 — kırmızı (6812332c, düzeltmesiz proxy) → yeşil (düzeltme)

Probe: `tmp-ng659/probe-red.ts` (oturumlu platform admin, `/api/admin/documents/upload`, geçersiz `kind` bilerek; Origin'siz başarılı ayrıştırmada `bad_kind` beklenir).

```
# 6812332c (kırmızı)
size=10.5MB  no-Origin -> 400 bad_kind  |  own-Origin -> 400 bad_form   <- REGRESYON
size=15MB    no-Origin -> 400 bad_kind  |  own-Origin -> 400 bad_form   <- REGRESYON
foreign-Origin(1KB) -> 403 FOREIGN_ORIGIN

# 9fb1f433 (yeşil, son kod, son build)
size=1MB     no-Origin -> 400 bad_kind  |  own-Origin -> 400 bad_kind
size=9MB     no-Origin -> 400 bad_kind  |  own-Origin -> 400 bad_kind
size=10.5MB  no-Origin -> 400 bad_kind  |  own-Origin -> 400 bad_kind
size=15MB    no-Origin -> 400 bad_kind  |  own-Origin -> 400 bad_kind
foreign-Origin(1KB) -> 403 FOREIGN_ORIGIN
```

Regresyon testleri: `src/lib/request-origin.test.ts` (kural tablosu), `src/lib/request-origin-coverage.test.ts` (her yazma rotasında çağrı + ilk gövde okumadan önce + URL-çözülemez/Origin-yok durumları), `tests/api/gdpr-500-body.test.ts` (handler imzası `Request` alacak şekilde güncellendi).

### K2 — 2xx (oturumlu, kendi Origin'imiz)

Probe: `tmp-ng659/probe-2xx.ts` (`/api/feedback`, JSON, oturum çerezi).

```
own-Origin(https://nexagrant.com) -> 201 {"ok":true,"id":"cmya3ro880000vkfsr2opuem4","priority":"P3",...}
no-Origin -> 201 {"ok":true,"id":"cmya3roa20002vkfstwdh6jch",...}
foreign-Origin -> 403 {"error":"Forbidden","code":"FOREIGN_ORIGIN"}
```

### K3 — bellek (eşzamanlı 10, 25 MB gövde, oturumsuz; RSS ps ile)

Öncesi (6812332c, proxy tamponlaması açık) ve sonrası (9fb1f433) aynı probe (`tmp-ng659/mem-probe.mjs`):

```
ÖNCE  own-Origin conc=10:    rssBefore 356MB  peak 449MB  delta +93MB  (statuses 401)
ÖNCE  foreign conc=10:       delta +10MB (403)
ÖNCE  none conc=10:          delta 0MB  (proxy çalışmıyor)

SONRA own-Origin conc=10:    rssBefore 267MB peak 272MB delta +5MB   (401)
SONRA foreign conc=10:       rssBefore 272MB peak 280MB delta +8MB   (403)
SONRA none conc=10:          rssBefore 280MB peak 287MB delta +6MB   (401)
SONRA own-Origin conc=1:     delta 0MB (401)
SONRA tekrar (r1): own +2MB | foreign 0MB | none +1MB ; (r2): own +3MB | foreign 0MB | none 0MB
```

Yorum: 9. ve 10. madde arası ilk koşudaki 6–8 MB, `rssBefore`'un koşudan koşuya kaymasıyla (267→293 MB, istek işi değişmeden) örtüşüyor; tekrarlarda delta 0–3 MB. Tamponlama kaynaklı ~10 MB/istek amplifikasyon kalktı.

### K4 — S3: headless Chromium, çapraz-port text/plain form → M0 kontrolü

Düzeltmeli build (9fb1f433 öncesi son hâl; M0 manifest geçici olarak `ga`, commit'e girmedi):

```
[fixed] result page: {"error":"Forbidden","code":"FOREIGN_ORIGIN"}
[fixed] CallFitCheck rows before=0 after=0 (consumed=0)
```

Kontrol (düzeltmesiz M0 rotası, geçici): 

```
[unfixed-retry] result page: {"error":"forbidden","code":"PLAN_UPGRADE_REQUIRED","module":"M0"}
[unfixed-control] CallFitCheck rows before=0 after=0 (consumed=0)
```

Kontrol başarısız: tenant M0 modül erişimini (Subscription → getEntitlements, `src/lib/billing.ts`) geçemedi; `planId: 'ultra'` (PLAN_GRANTS'te tüm modüller) denendi, sonuç aynı. Yani istek handler'a ulaştı ve çerez gönderildi (401 değil), ama sayaç için bu koşu bir şey kanıtlamıyor. Sayaç kontrolünü düzeltmesiz build'de ölçmek için kontrol tenant'ının entitlement'ını çözmek gerekiyor.

### K5 — test ve kalite kapısı (rebase sonrası, 9fb1f433)

```
pnpm typecheck  -> TC_RC=0
pnpm lint       -> TC_RC=0, "✖ 9 problems (0 errors, 9 warnings)" (değişmeyen dosyalar: expert-prereg, leads, m18 e2e)
pnpm test       -> Test Files 914 passed | 4 skipped (918); Tests 12709 passed | 76 skipped (12785)
commit kapısı (pre-commit: eslint + tsc, staged)  -> "✓ Kapı temiz (staged kapsamı)"
```

## Değişen dosyalar

- 36 rota (`src/app/api/**/route.ts`): `refuseForeignOrigin` çağrısı + import; 39 handler. Dokunulmayan: webhooks/*, csp-report, /api/auth.
- `src/lib/request-origin.ts`: `refuseForeignOrigin(request)`, `isCheckedWrite` (fail closed), yorum güncellendi.
- `src/lib/request-origin-coverage.test.ts` (yeni): rota kapsamı + Request tabanlı testler.
- `src/proxy.ts`, `src/lib/security-headers.test.ts`: 3197bb70 hâline döndü.
- `src/proxy-origin.test.ts`: silindi.
- `tests/api/gdpr-500-body.test.ts`: handler'lara `Request` argümanı.

Geçici, commit'e girmeyen: `tmp-ng659/` (probe ve betikler), `.env` (gitignore; izole DB, `EMAIL_OPTOUT_SECRET`, `NEXT_PUBLIC_APP_URL=http://localhost:5823`), Docker konteyneri `ng659-pg` (127.0.0.1:5828).

## Riskler ve açık sorular

1. **Anonim / imzalı-token rotalarında kapsam** (yukarıda). Karar gerekli.
2. **Yerel production'da kendi localhost Origin'imiz 403 alır:** `appUrl()` production'da loopback'i geçersiz sayıp `https://nexagrant.com`'a düşüyor (`[app-url] NEXT_PUBLIC_APP_URL is a loopback`). Canlıda etkisiz (canonical domain), ama `next start` ile yerel test yapan herkes etkilenir. Test probe'ları `PROBE_OWN=https://nexagrant.com` ile çalıştı.
3. **S3 kontrolü tamamlanmadı** (K4). "Düzeltmesiz hâlde hak harcanıyor" iddiası bu turda kanıtlanmadı; yalnızca düzeltmeli hâlde 403 + sayaç sabit gözlendi.
4. Import satırı bazı rotalarda dosyanın doküman yorumunun üstüne düştü (derlenir, yalnızca yerleşim). Temizlik gerekiyorsa ayrı iş.
5. Bellek ölçümü tek makinede (WSL Ubuntu, Next 16.4.5 production); RSS koşular arası kayıyor, delta yönü net ama mutlak değer güvenilir değil.

## Yapılmayanlar

- **Push, PR (base `dev`), tam `pnpm gate`:** kart kapsamı dışı (yerel commit).
- **S3 düzeltmesiz kontrol:** K4'te açıklandı; kontrol tenant'ı için M0 entitlement çözülmeli.
- **`docker rm -f ng659-pg`:** bırakıldı (S3 kontrolü için DB lazım); iş tamamlanınca kaldırılacak.
- **`results:index`:** çalıştırılmadı (betik varlığı doğrulanmadı).

## Platform beyanı

Çalıştırıldı: Windows 11 Pro (host) üzerinde **WSL Ubuntu-24.04 (Linux)** içinde; Node/pnpm, Next 16.4.5 production build + `next start`, Docker `pgvector/pgvector:pg16` (127.0.0.1:5828), Playwright Chromium (headless). **macOS ve Windows native koşumu yapılmadı.** Bağımlılık notu: `appUrl()` ve e2e `BASE_URL` yerel Linux prod'da loopback davranışına bağlı (bkz. risk 2).

## Hafıza

Kalıcı öğrenimler `D:\.agentspace\memory\agents\sec-gnd\` altına yazılacak (DONE öncesi).
