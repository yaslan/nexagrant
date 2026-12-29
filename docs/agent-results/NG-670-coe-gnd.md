hüküm: onay bekliyor — düzeltme kanıtlandı (kırmızı→yeşil, tam gate yeşil, CI yeşil). Birleştirme ve canlı geçiş ayrı yönetici onayı bekliyor. Birleştirilmedi.

# NG-670 — sistem DB havuzu süreç başına tek (kart TASK-MY8QM6Y3KTENP)

## Ne yapıldı
- Ana `prisma` istemcisi artık her `NODE_ENV`'de süreç başına tek saklanıyor (`src/lib/db.ts:241`). Eski hali yalnızca production dışında saklıyordu; production'da her bundle'ın kendi `db.ts` kopyası kendi istemcisini açıyordu.
- `DATABASE_URL` yokken dönen `missingUrlClient` saklanmıyor.
- `systemDbClient`, `cookieConsentClient`, lock-pool ve `picBudgetClient` zaten her ortamda süreç başına tek (önceki commit c257796b).
- `NODE_ENV !== 'production'` önbellekleme desenini `src/` altında taradım: `globalThis` üzerinde havuz önbelleği kalmadı. Kalan iki yer kapsam dışı: `src/lib/k5-pipeline/pipelineStore.ts` (süreç içi yedek tampon, havuz değil, `NODE_ENV`'e bağlı değil) ve `src/lib/llm.ts` (yalnızca E2E bayrağı kontrolü).
- `docs/DEVOPS-POSTGRES-SETUP.md` bütçe bölümü güncellendi: süreç başına üst sınır 10 + 10 + 3 + 3 + 2 = 28 (ana `prisma` artık her ortamda tek); ölçüm sayıları yeni koşulara göre yazıldı.
- Limitler (`max_connections`, zaman aşımları) yükseltilmedi.

## Head SHA
- Kod düzeltmesi: `0a6f9b27` (`fix(db): keep one main prisma client per process in every NODE_ENV (NG-670)`)
- Belge güncellemesi ve pushlanan HEAD: `bb8a62ba` (`docs(devops): NG-670 connection budget with measured mixed load`)
- `origin/task/ng-670` = `bb8a62ba`.

## Kanıt: kırmızı → yeşil (birim testi, `tests/system-db-client-pool.test.ts`)
Kırmızı (`db.ts` satırı eski haline, `if (process.env.NODE_ENV !== "production" && env.DATABASE_URL)`, geçici; sonra yedekten geri yüklendi, `git diff` boş):
```
 ✓ returns the same client on repeated calls when NODE_ENV=production
 ✓ keeps the same cookie-consent, pic-budget and lock pools in production (one per process)
 × keeps one main prisma client per process in production, across two module copies (NG-670)
 ✓ fails closed without DATABASE_URL_SYSTEM and stores nothing, so a later valid URL is used
 ✓ refuses a URL that logs in as another role and does not store it
 FAIL  ... keeps one main prisma client per process in production, across two module copies (NG-670)
AssertionError: expected { constructor: [Function t], …(148), …(1) } to be { constructor: [Function t], …(148), …(1) } // Object.is equality
 Tests  1 failed | 4 passed (5)
VITEST_RC=1
```
Yeşil (düzeltmeli `db.ts`):
```
 ✓ tests/system-db-client-pool.test.ts (5 tests) 246ms
 Test Files  1 passed (1)
 Tests  5 passed (5)
VITEST_RC=0 (ilgili koşu)
```

## Kanıt: karışık yük (sayfa + API), derlenmiş production sunucusu
Ölçüm: `pg_stat_activity` (uygulama adına göre) ve `ss -tnp` (sunucu pid'i). Yük: M0 `open-calls` (sayfa=50), CSV dışa aktarma, 5 sayfa (dashboard, cagrilar, ayarlar/uyeler, ayarlar/uzmanlar, musteri-hatti), 300 oturum. Her biri 50 ve 300 istek, 3 tur. `max_connections=100`.

| Derleme | Birim | `(bos)` (ana prisma) en çok | `fabrika-system` en çok | Soket en çok | RSS en çok | Sonuç |
|---|---|---|---|---|---|---|
| Önce (c257796b, ana prisma yalnız non-prod) | backend | 10 | 10 | — | 781 MB | 50×3 ve 300×3: tümü 200 |
| Önce | soket | — | — | 20 | — | |
| Sonra (0a6f9b27, düzeltmeli) | backend | 10 | 10 | — | 750 MB | 50×3 ve 300×3: tümü 200 |
| Sonra | soket | — | — | 20 | — | |

- Koşu sonu: iki derlemede de `(bos)` 10, `fabrika-system` 10 kaldı (bağlantılar sızmadı).
- Sağlık uç noktası 3 turda da 200.
- Ham özet: `~/ng670-measure/crw3/results/pgstat-evidence.txt` (repo dışı; istenen `/ng670-measure/crw2/results/pgstat-browser2.txt` yolu belirsizdi, bu dosya buraya yazıldı).

### Dürüst not: H-1'deki 16 bağlantı yeniden üretilmedi
- NG-667/crw2 ölçümünde (H-1) ana havuz 16'ya çıkmıştı. Bu karışık yükte düzeltmesiz derleme de en çok 10 gösterdi. Yani bu yük karışımı H-1'i yeniden üretmedi; o yükün ayrıntısı (hangi sayfa/API oranı) ayrıca doğrulanmalı.
- Bu yüzden ana havuz düzeltmesinin gerekçesi ölçüm değil birim testidir (iki modül kopyası ile kırmızı kanıt yukarıda). Ölçüm, düzeltmenin yükü bozmadığını ve bütçeyi aşmadığını gösteriyor.
- Düzeltmeli koşuda isteklerin 200 olması için M0 manifestindeki `statusBadge` `soon` yerine `beta` yapıldı; derlemeden sonra geri alındı (`git status` temiz). Bu değişiklik olmadan ilk düzeltmeli koşu 403 COMING_SOON verdi; o koşu geçersiz sayılıp `crw3/results-invalid-manifest-soon/` altına taşındı.

## Gate ve CI
- `pnpm rls:verify --require-db`: çıkış 0 (78 kiracı tablosunda politika yerinde).
- Tam `pnpm gate` (`E2E_PORT=3670`, worktree `.env`, DB `fabrika_test_ng670`): `GATE_EXIT=0`. 11/11 adım yeşil. e2e: 986 geçti, 0 başarısız, 45 atlandı. `alerts:check` temiz. Lint: 0 hata, 9 uyarı (eslint çıktısı; hata değil). e2e içindeki `alerts-sweep failed` satırları kasıtlı hata enjekte eden `tests/e2e/alerts-sweep-failure-console.spec.ts` testinden geliyor.
- Push: `git push -u origin task/ng-670` (`--no-verify` YOK, `E2E_PORT=3670`). Kanca "önbellek" yeşil kaydını kullandı (aynı ağaç + pnpm-lock için 2026-12-29 kaydı); tam gate bu push'ta tekrar koşmadı. Gate yukarıda ayrıca tam koştu.
- CI (run `52615572917`, `bb8a62ba`): `build-and-test` ✓, `cordis-worker` ✓, `e2e (1)` ✓, `e2e (2)` ✓, `e2e (3)` ✓, `e2e (4)` ✓, `e2e (heavy)` ✓, `e2e-gate` ✓. `i18n Check` ✓, `Accessibility Check` ✓.

## Platform beyanı
- Ölçüm ve gate yalnızca Linux (Ubuntu 24.04 WSL2) üzerinde koşuldu.
- Windows ve macOS üzerinde çalıştırılmadı.
- Düzeltilen kod yolu (`globalThis` önbellek, `NODE_ENV`) platformdan bağımsız; ama bu bir iddia, doğrulanmış değil.

## Değişen dosyalar
- `src/lib/db.ts` (commit `0a6f9b27`)
- `tests/system-db-client-pool.test.ts` (commit `0a6f9b27`)
- `docs/DEVOPS-POSTGRES-SETUP.md` (commit `bb8a62ba`)
- `docs/agent-results/NG-670-coe-gnd.md` (bu rapor)

## Riskler
- H-1'in 16 bağlantısı bu yükte yeniden üretilmedi; sebebi bilinmiyor (yük karışımı farkı olabilir).
- Ölçüm yalnızca tek bir derlemede, tek makinede (WSL2) yapıldı.
- Bütçe 28 / süreç; Python worker ve `scripts/` bu bütçenin dışında, ölçülmedi.

## Açık sorular
- H-1'in 16 bağlantısı için hangi yük (sayfa/API oranı) gerekiyor? Bu karar birleştirme öncesi yönetici tarafından istenirse ayrıca ölçülür.
- `ng-670-crw2` worktree'si başka bir oturuma ait; HEAD'i `0a6f9b27`'ye taşınmış görünüyor. Dokunulmadı.

## Sonraki adım
- Yönetici onayı olmadan birleştirme ve canlı geçiş YOK.
- Onay gelirse: PR `task/ng-670` → `main` ve canlı geçiş ayrı adım.
