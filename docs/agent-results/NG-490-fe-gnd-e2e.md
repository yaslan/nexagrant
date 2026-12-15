# NG-490 — e2e kanıtı: bildirim zili yükleme hatası

**Hüküm: KISMİ.** Zil hatası artık yakalanıyor ve sayfa çalışmaya devam ediyor (yeni spec, test 1: 4/4 yeşil). Ancak `pipeline-note-add-gated` sayımında `unhandledRejection` 0'a inmedi (8 → 4); kalan 4 zil dışı bir kaynaktan geliyor (aşağıda). Ayrıca "Konsorsiyum'a hemen tıkla" testi (test 2) yaklaşık her 13 koşuda bir, nedeni henüz kesin olmayan bir `unhandledRejection` yüzünden kırmızı çıkıyor.

**Platform beyanı:** Linux (WSL2 Ubuntu 24.04) üzerinde koşuldu. Dokunulan kod tarayıcı tarafı React; işletim sistemine bağlı yol, süreç veya kabuk bağımlılığı yok. mac ve Windows'ta koşulmadı (koşulamadı: bu oturumda yalnız WSL'de çalıştırıldı); kod yolu platforma bağlı olmadığı için davranışın aynı olması beklenir.

## Ne yapıldı

1. **Kök neden (kanıt):** `listNotifications` action id'si dev manifestinde `40b4c2c46b74ecdd4af62f633c17be77574d15d5f4` (`.next/dev/server/server-reference-manifest.json`, exportedName `listNotifications`, `src/actions/user/notifications.ts`). Kartta yazan `40a8508369ff…` öneki bu manifestle eşleşmiyor; kartın önekini değil manifest kaydını esas aldım. Düzeltmesiz `src/components/UserMenu.tsx` içinde `refreshNotifications` (`listNotifications().then(...)`) rett'i yakalamıyordu; mount ve sekme odağında çağrılıyordu.
2. **Düzeltme:** lider tarafından `a97f01cb` (`fix(ui): catch notification load failures in user menu (NG-490)`) olarak zaten commit edilmiş. Bu koşuda o dosya değiştirilmedi; ölçümler `a97f01cb^` (önce) ve `a97f01cb` (sonra) üzerinden alındı.
3. **Yeni e2e spec:** `tests/e2e/user-menu-bell-load-failure.spec.ts` (commit edilecek). Yalnız `listNotifications` action id'si 500'e çevriliyor; diğer action'lar geçiyor. İki test:
   - Test 1: pano açılır, zil hatası `[user menu] notifications failed to load` uyarısıyla loglanır, `pageerror` boş kalır, pano kullanılabilir kalır.
   - Test 2: pano açılır, kart ▼ ile açılır, "👥 Konsorsiyum" bağlantısına hemen tıklanır; Next geliştirici göstergesinde "Issue" görünmemeli, `pageerror` boş olmalı.

## Kanıt (ham sayılar)

`pipeline-note-add-gated` spec'i (`task/ng-475` dalından yalnız ölçüm için alındı, commit edilmedi) iki koşuda:

| Koşu | `unhandledRejection` satırı | `[user menu]` uyarısı |
|---|---|---|
| Önce (`a97f01cb^`, düzeltmesiz) | **8** | 0 |
| Sonra (`a97f01cb`, düzeltmeli) | **4** | 4 |

- Önce 8 = zil 4 + pano 4. Sonra zil 4'ü `[user menu]` uyarısına döndü; kalan 4 `unhandledRejection` pano kaynaklı (`board.tsx:126`, `getOpportunityFormMembers().then(...)`, catch'siz; NG-475'in kendi üye yükleme hatası). Kart kapsamı yalnız `UserMenu.tsx` ve yeni spec olduğu için `board.tsx` değiştirilmedi.
- Bu spec, `task/ng-490` dalında iki testi de kırmızı veriyor (`toBeDisabled` ve hata satırı beklemesi): NG-475'in düğme/hata durumu bu dalda yok. Sayımlar yalnız ölçüm olarak alındı, spec'in geçmesi beklenmiyordu.

Yeni spec:

| Koşu | Sonuç |
|---|---|
| Düzeltmesiz `UserMenu.tsx` (`a97f01cb^`) | Test 1 kırmızı (`unhandledRejection` 8); Test 2 kırmızı (Issue göstergesi) |
| Düzeltmeli, ilk koşu | Test 1 yeşil; Test 2 yeşil |
| Düzeltmeli, 10'lu tekrar (test 2) | 1 kırmızı / 10 (`unexpected response` runtime hatası, Issue göstergesi) |
| Düzeltmeli, 10'lu tekrar (test 2, son) | 10/10 yeşil |
| Düzeltmeli, toplam test 2 | yaklaşık 2 kırmızı / 27 koşu |

Lint: `pnpm lint` → exit 0. Typecheck: `pnpm typecheck` → exit 0.

## Ekran görüntüleri

- `docs/agent-results/NG-490-screenshots/01-bell-load-failed-board-usable.png`: zil 500 döndü, pano kullanılabilir.
- `docs/agent-results/NG-490-screenshots/02-before-click.png`: tıklamadan önce, kart açık.
- `docs/agent-results/NG-490-screenshots/03-after-click-no-issue-badge.png`: tıklamadan sonra, "Issue" göstergesi yok (düzeltmeli koşu).
- `docs/agent-results/NG-490-screenshots/red-prefix-03-click-issue-badge.png`: düzeltmesiz koşudan, sol altta "1 Issue" göstergesi görünüyor (önce).

Konsorsiyum sayfası modül kapsamı dışı mesajı gösteriyor (plan: Pro/Ultra). Bu test için beklenen; hata değil.

## Değişen dosyalar

- `tests/e2e/user-menu-bell-load-failure.spec.ts` (yeni)
- `docs/agent-results/NG-490-fe-gnd-e2e.md` (bu rapor)
- `docs/agent-results/NG-490-screenshots/*.png` (4 kare)

Commit edilmeyen / dokunulmayan: `tests/e2e/zz-measure-pipeline-note.spec.ts` (silindi, ölçüm için geçici), `src/components/UserMenu.tsx` (lider commit'i olduğu gibi), `docs/agent-results/NG-490-fe-gnd.md` (çalışma ağacında lider tarafından değiştirilmiş; dokunulmadı).

## Riskler

- **Test 2 kırılgan.** Yaklaşık 2/27 koşuda `An unexpected response was received from the server.` runtime hatası çıkıyor. Hata, bağlantıya tıklama ve konsorsiyum sayfasına geçiş sırasında, zilin 500'lü `listNotifications` isteği hâlâ uçuşta iken ortaya çıkıyor. Yakalanan promise `refreshNotifications` içinde işlendiği için bu, zil kodunun catch'siz bir yolu gibi görünmüyor; React/Next'in action yanıtını geçiş sırasında ele alışından kaynaklanıyor olabilir. Stack alınamadı (test Issue kontrolünde düştüğü için sıra değişti; sonraki koşuda `pageErrors` önce kontrol ediliyor, stack da yakalanıyor). Bu, test 2'yi kırmızı yapıyor: spec hatayı gizlemiyor.
- `[user menu]` uyarısı koşu başına birden fazla yazılıyor (strict mode/çift effect); "bir kez" değil, yüklemede 2 kez/sayfa. Uyarı spam'i değil, ama gürültü.

## Açık sorular

1. **Pano `board.tsx:126`** (`getOpportunityFormMembers().then` catch'siz) kalan 4 `unhandledRejection` kaynağı. Kart kapsamı dışında; NG-490 kapsamına alınmalı mı, yoksa ayrı kart mı açılmalı? Önerim: ayrı kart (NG-481/NG-475 kalıbı zaten var).
2. **Test 2 flakiness:** ya test 2'nin tıklamasını zil yüklemesinin tamamlanmasını bekleyecek şekilde yeniden düzenleyelim (kart "hemen tıkla" gereksinimini esnetir), ya da runtime hatasının kaynağını stack ile bulalım. Önerim: önce stack almak için birkaç koşu daha; yeterli değilse test 2'yi ayrı bir kart olarak bırakıp tıklamayı bekleme ile sabitlemek.

## Sonraki adım

- Lider onayıyla: `tests/e2e/user-menu-bell-load-failure.spec.ts` + bu rapor + ekran görüntüleri commit edilir (push lider tarafında). Açık soru 2 çözülmeden test 2 "yeşil" sayılmamalı.
- Gate, lider tarafında: `pnpm gate` (CLAUDE.md "Worktree'de gate") bu commit'ten sonra koşulmalı.
