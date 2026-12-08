# NG-490 — UserMenu bildirim zili: yakalanmamış ret (unhandledRejection)

**Hüküm: KISMİ.** Kod düzeltmesi yapıldı, birim testiyle kırmızı→yeşil kanıtlandı, lint ve typecheck temiz. Kartın e2e (`pipeline-note-add-gated` 4→0 sayımı), yeni tarayıcı e2e'si ve gerçek tıklama/ekran görüntüsü adımları **koşulamadı** (aşağıda neden var). Bu yüzden kart DoD'sinin e2e maddeleri işaretlenmedi.

## Ne yapıldı

1. **Kök neden (kod okumasıyla, satır numaralarıyla):** `src/components/UserMenu.tsx` içinde `refreshNotifications` (orijinal dosyada satır 226-235) `listNotifications().then(...)` döndürüyordu; `.catch` yoktu. Çağıranlar `useEffect` içinde (`void refreshNotifications()`, orijinal 241 ve 243) ve pencere odağı olayında bunu atıyordu. Action 500 dönünce ya da istemci geçişinde RSC olmayan yanıt gelince ret yakalanmadan kalıyordu.
   - Action id → `listNotifications` eşlemesi (`.next/dev/server/server-reference-manifest.json`) bu oturumda **doğrulanmadı**: dev sunucusu koşulmadığı için manifest üretilmedi. Eşleme kartın tarifinden alındı; kod-okuma kanıtı yukarıdaki satırlardır.
2. **Düzeltme (`src/components/UserMenu.tsx`):**
   - `mountedRef` (effect ile `true`/temizlemede `false`) ve `reportUnlessLeft` eklendi; NG-481 `board.tsx` kalıbıyla aynı: ret, `LEAVE_GRACE_MS = 1500` ms sonra hâlâ mount'luysa raporlanır.
   - `refreshNotifications` artık iki argümanlı `.then(onOk, onErr)` kullanıyor: `onOk` unmount sonrası setState yapmaz; `onErr` `console.warn('[user menu] notifications failed to load: <mesaj>')` yazar (sayfadan çıkıldıysa sessiz). Rozet önceki değerinde kalır; yeni UI metni yok. Hata **yutulmadı**.
   - Mesaj için mevcut `errorMessage` (`@/lib/errors`) kullanıldı.
   - Kart adım 3 (aynı dosyadaki diğer zincirler): `markAllAsRead` ve `markSingleAsRead` içindeki `await markNotificationsRead(...)` da reddedebiliyordu (tıklama işleyicisinden yakalanmayan ret). `try/catch` + `console.warn` ile sarıldı.
   - `src/actions/user/notifications.ts` **değiştirilmedi**.
3. **Yeni birim testi:** `tests/user-menu-notifications-failure.test.tsx` (jsdom + RTL, sahte zamanlayıcı). 4 senaryo: canlıyken ret → uyarı; unmount sonrası ret → sessiz; grace içinde unmount → sessiz; başarılı yükleme → uyarı yok.

## Kanıt (ham çıktı)

Kırmızı→yeşil (orijinal `origin/dev` sürümü geçici olarak yerine kondu, sonra düzeltme geri yüklendi):

```
RED (orijinal UserMenu.tsx):
 × logs a warning when the load rejects while the menu is still mounted
 ✓ stays silent when the menu unmounts before the rejection
 ✓ stays silent when the menu unmounts within the grace period after the rejection
 ✓ does not warn when the load succeeds
 Tests 1 failed | 3 passed (4)

GREEN (düzeltilmiş):
 Test Files 2 passed (2)   Tests 7 passed (7)   (yeni test 4 + tests/user-menu-role-honesty.test.ts 3)
```

Mevcut UserMenu ile ilgili suite'ler (`user-menu-role-honesty`, `brand-surfaces-render`, `fabricated-fallbacks`, `fabricated-identity-strings`, `app-shell-module-list-failure`): **5 dosya, 62 test, hepsi geçti.**

Lint ve typecheck:

```
pnpm exec eslint src/components/UserMenu.tsx tests/user-menu-notifications-failure.test.tsx  → exit 0
pnpm lint                                                                                      → exit 0
pnpm typecheck                                                                               → 0 "error TS" (db:generate sonrası)
```

Not: `pnpm typecheck` ilk koşuda Prisma client üretilmediği için yüzlerce hata verdi (`@prisma/client` export eksik); `pnpm db:generate` (DB gerektirmez) sonrası 0 hata. Bu, kod değişikliğiyle ilgili değildir.

## Koşulamayan adımlar (ve neden)

- **`unhandledRejection` 4 → 0 sayımı ve `pipeline-note-add-gated.spec.ts`:** Spec bu worktree'nin dalında yok; yalnızca `task/ng-475` ve `task/ng-481` dallarında var. Ayrıca gerçek e2e, izole Postgres + `.env` + Next sunucusu gerektirir.
- **İzole DB / `.env`:** Docker konteyneri `ng490-pg` (127.0.0.1:56490) ayağa kalktı, `.env.example` kopyalandı. Ancak `.env` dosyasını okumak/düzenlemek bir **deny kuralıyla engellendi** (`grep .../.env ... blocked by a deny rule`). Bu izni aşmaya çalışmadım; DB URL'si güncellenmediği için db:setup ve e2e koşulmadı. Kapanış için: `.env` izni verilirse `DATABASE_URL` → `127.0.0.1:56490/ng490`, sonra `pnpm db:setup` ve e2e.
- **Yeni tarayıcı e2e'si + ekran görüntüsü + "Konsorsiyum" gerçek tıklaması:** aynı nedenle yapılmadı. Overlay "Issue" rozeti kontrolü yapılmadı.
- **`pnpm install`:** Windows Node'da UNC yolu üzerinde panic verdi (`thread caused non-unwinding panic`). WSL Ubuntu içinde (`pnpm 11.25.0`, `node v26.5.0`) `pnpm install --frozen-lockfile` başarıyla tamamlandı; tüm komutlar WSL'de koşuldu.

## Değişen dosyalar

- `src/components/UserMenu.tsx` (değiştirildi)
- `tests/user-menu-notifications-failure.test.tsx` (yeni)
- `docs/agent-results/NG-490-fe-gnd.md` (bu rapor)

Commit'e **dahil edilmedi**: worktree'deki diğer ajanlara/ana checkout'a ait görünen mod değişiklikleri (`create_manifests.sh`, `deploy/*`, `docs/agent-results/TASK-*/…`). `git add -A` kullanılmadı.

## Riskler

- E2E kanıtı yok: `unhandledRejection` sayımı önce/sonra **ölçülmedi**. Düzeltmenin gerçek tarayıcıda ret sayısını 0'a indirdiği yalnız birim testiyle (ret-yakalama mantığı) gösterildi, tarayıcı zamanlamasıyla değil.
- Grace süresi (1500 ms) NG-481'den kopyalandı; zil için ayrıca ayarlanmadı.
- `markAllAsRead`/`markSingleAsRead` değişikliği kapsamı biraz genişletiyor (kartın adım 3'ü bunu istiyor), ama bu yollar için tarayıcı testi yok.

## Açık sorular

1. `.env` okuma/yazma izni: e2e ve gate için bu worktree'de `.env` gerekiyor. İzin verilsin mi, yoksa gate'i liderin tarafı mı koşsun?
2. Kartın referans ettiği `pipeline-note-add-gated.spec.ts` NG-475/NG-481 dallarında; NG-490 bu spec'i kendi dalına alacak mı, yoksa lider NG-475 birleştikten sonra mı sayacak?

## Platform beyanı

- Koşulan platform: **Linux (WSL Ubuntu 24.04)** — lint, typecheck, vitest birim testleri burada koştu. Ana makine Windows 11, `pnpm install` Windows Node'da UNC yolunda çöktüğü için kurulum WSL içinde yapıldı.
- Değişiklik tarayıcı tarafı React kodudur; işletim sistemine bağlı yol, süreç öldürme, kısayol metni veya izin kodu içermez → mac/Windows'ta davranış aynı beklenir (kodla doğrulandı, koşulmadı).
- Tarayıcı e2e'si: **koşulamadı** (neden yukarıda).

## Sonraki adım

`.env` izni geldikten sonra: `pnpm db:setup` (izole DB), spec'i `task/ng-475`/`task/ng-481`'den alıp `E2E_PORT` (boş bir port) ile `playwright test` koşusu, `grep -c unhandledRejection` önce/sonra, yeni e2e (yalnız zil 500), ekran görüntüleri. Ardından lider gate ve push'u yapar.
