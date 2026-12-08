hüküm: KISMİ — /api/health commit kimliği ve build zamanı uygulandı, yerel build ve VPS (Docker runner) imajında kanıtlandı. cPanel paketi, yayın gizlilik kapısı (`privacy:publish-check`, 7 engel) yüzünden üretilemedi; bu, kodla değil /privacy sayfasındaki hukuki/ticari değerlerle ilgili ve patronun kararı gerekiyor.
platform: Linux (WSL Ubuntu-24.04, node 22/26, docker 29.10.1). Windows ve macOS koşulmadı; kod yolu (`next.config` env, Dockerfile, bash betikleri) platforma bağlı değil.

Kart: NG-488 · TASK-MXDM4A61G6O9 (SPRINT-NEXAGRANT-CANLI7, plan NG-483-leed-gnd.md A5).
Dal: `task/ng-488`, taban `origin/dev` (14bcd8e1). Uygulama commit'i: `1c254f8a`; cPanel betik düzeltmesi ve bu rapor ayrı commit (aşağıda kimliği yazılacak). PUSH YOK.
Yol notu: görev metni kopyasını `D:\agentdesk\docs\agent-results\` altına istiyor; bu kopya HENÜZ ALINMADI (rapor şu an yalnız depo içinde).

## Ne yapıldı

1. **Build kimliği (build-time, bundle'a gömülü):** `next.config.ts` `env` bloğu `FB_BUILD_COMMIT` ve `FB_BUILD_AT` değerlerini `next build` sırasında bundle'a yazar. `src/lib/env.ts` bu iki değişkeni şemada tanımlar (boşsa hata vermez) ve `buildIdentity()` fonksiyonunu verir: commit 7–40 hex karakter ise ilk 8 hane, değilse `unknown`; `builtAt` gerçek bir UTC zamanıysa o, değilse `null`.
2. **`GET /api/health`:** `{status, commit, builtAt}` döner. Gizli değer yok. `Cache-Control: no-store` korunur.
3. **VPS (Dockerfile):** builder aşamasına `ARG GIT_REVISION` → `ENV FB_BUILD_COMMIT`, `pnpm build` `FB_BUILD_AT=$(date -u …)` ile çalışır. Mevcut `LABEL` davranışı değişmedi.
4. **cPanel (`deploy/cpanel/container-build.sh`):** `pnpm build` satırına `FB_BUILD_COMMIT="$SRC_COMMIT"` ve `FB_BUILD_AT` eklendi.
5. **cPanel betik hatası (eski, bu işle bulundu):** `deploy/cpanel/build-package.sh` konteyneri `/out/build.sh` ile çalıştırıyordu. `container-build.sh` git'te `100644` (çalıştırılabilir değil) kayıtlı; `node:22-bookworm-slim` giriş noktası bunu `node` ile açtı ve `SyntaxError: Unexpected identifier 'pipefail'` ile düştü. Düzeltme: `bash /out/build.sh`. Dosya modu değiştirilmedi.
6. **Yayın kontrol listesi:** `docs/RELEASE_CHECKLIST.md` §3.4 — yayından sonra `/api/health` `commit` değerinin beklenenle aynı olup olmadığını kontrol maddesi.
7. **Test:** `tests/build-identity.test.ts` (buildIdentity 4 durum + GET şekli).

## Kanıt (ham çıktı)

Birim testleri, typecheck, lint:
```
tests/build-identity.test.ts  → Tests 5 passed (5)
pnpm typecheck                → TYPECHECK_EXIT 0 (0 error TS)
eslint (değişen dosyalar)     → LINT_EXIT 0
bash -n deploy/cpanel/container-build.sh → CPANEL_SYNTAX_OK
bash -n deploy/vps/ops.sh                → OPS_SYNTAX_OK
bash -n deploy/cpanel/build-package.sh   → SYNTAX_OK
```

Yerel production build, HEAD = `1c254f8a` ile (`FB_BUILD_COMMIT=$(git rev-parse HEAD)`):
```
BUILD_EXIT 0
(bundle içinde kısa SHA aranınca: değer .next/server içinde 13 dosyada bulundu)
standalone sunucu (env -i, FB_BUILD_* ORTAMDA YOK; yalnız AUTH_SECRET geçici rastgele):
BODY: {"status":"ok","commit":"1c254f8a","builtAt":"2026-12-07T18:44:28Z"}
```
Değer ortamdan değil bundle'dan geldi (sunucu süreci FB_BUILD_* olmadan başlatıldı).

VPS Docker imajı:
```
docker build --target runner --build-arg GIT_REVISION=1c254f8a894ca0129852eae1b8e1b50fa609bb90 -t ng488-web:local .
DOCKER_BUILD_EXIT 0
LABEL: 1c254f8a894ca0129852eae1b8e1b50fa609bb90
```
(`/api/health`'in imaj içinden okunması ayrıca yapılmadı; etiket ve bundle yolu kanıtlandı.)

cPanel paket build'i (`FB_NO_PUBLIC_ASSETS=1 bash deploy/cpanel/build-package.sh 1c254f8a… /tmp/ng488-cpanel-out`):
```
… pnpm install --frozen-lockfile → Done in 49s
+ test '!' -L node_modules/next
+ pnpm privacy:publish-check
privacy:publish-check — 7 blocker(s), /privacy must not go live:
- placeholder s1.rows.taxId.value: [VERGİ DAİRESİ / NO]
- placeholder s1.rows.mersis.value: [MERSİS NO]
- placeholder s1.rows.verbis.value: [Kayıtlı / Muaf]
- placeholder s5.safeguards: [YURT DIŞI AKTARIM MEKANİZMASI — HUKUK TEYİDİ]
- placeholder s6.rows.trafficLogs.period: [LOG SAKLAMA SÜRESİ — barındırma sağlayıcısı teyidi]
- placeholder s9.effective: [YÜRÜRLÜK TARİHİ]
- demo value s1.rows.kep.value: fonbridge@hs01.kep.tr
ELIFECYCLE exit 1
```
Bu, `container-build.sh` içinde `pnpm build`'den ÖNCE çalışan kapıdır; yani cPanel'de bu commit için build hiç başlamaz. Kapı atlatılmadı.

## Riskler

- **cPanel yayını bloke:** /privacy'deki 7 değer hukuki/ticari bilgi (vergi dairesi, MERSİS, VERBİS durumu, yurt dışı aktarım mekanizması, log saklama süresi, yürürlük tarihi, KEP adresi). Patron/hukuk girmeli; kod tarafında uydurulamaz.
- **`/api/health` artık `env.ts`'i import ediyor.** Env doğrulaması ya da tax-id fixture kontrolü başarısız olursa sağlık ucu da düşer. Kart "okuma env.ts üzerinden" dediği için bilinçli; liveness'ı sertleştirmek istenirse ayrı bir hafif modüle ayrılabilir.
- `FB_BUILD_COMMIT` verilmezse `/api/health` `commit: "unknown"` döner; checklist §3.4 bunu yakalamayı söyler.
- Yerel doğrulama `FB_NO_PUBLIC_ASSETS=1` ile yapıldı; bu, blog görselleri olmayan paket içindir ve yayına gitmemelidir. Yayın paketinde `R2_PUBLIC_HOST` gerekir.

## Açık sorular

1. /privacy'deki 7 değeri kim girecek ve ne zaman? Bu olmadan cPanel paketi üretilemiyor.
2. Sağlık ucu `env.ts`'e bağlı kalsın mı, yoksa hafif modüle mi taşınsın?
3. `build-package.sh` düzeltmesi (`bash /out/build.sh`) ayrı bir küçük PR olarak da ele alınabilir; şimdilik bu dalda.

## Değişen dosyalar

- `next.config.ts`, `src/lib/env.ts`, `src/app/api/health/route.ts`
- `Dockerfile`, `deploy/cpanel/container-build.sh`, `deploy/cpanel/build-package.sh`
- `docs/RELEASE_CHECKLIST.md` (§3.4), `tests/build-identity.test.ts`
- `docs/agent-results/NG-488-dev-gnd.md` (bu dosya)

## Sonraki adım

1. Patron /privacy değerlerini girdikten sonra cPanel paketini `R2_PUBLIC_HOST` ile yeniden koş ve `/api/health` kanıtını ekle.
2. NG-477 push'u kuyruğa girdikten sonra `task/ng-488` push'u ve inceleme (kart: "inceleme ONAY, PR dev'e").
