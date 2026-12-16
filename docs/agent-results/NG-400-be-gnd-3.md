# NG-400 — dev CI kırmızı (ikinci deneme, be-gnd)

**Ajan:** be-gnd · **Tip:** bug (regresyon, dev kırmızı) · **Kart:** TASK-MX0LFNLMMS1AR
**Dal:** `task/ng-400` (base `origin/dev` = `302dfa92`) · **Platform:** Linux (WSL2 Ubuntu 24.04, ana makine Windows 11)

## Sonuç (hüküm)

Kök neden ölçümle bulundu ve yeniden üretildi: `tests/public-intake-append-only.live.test.ts` ExpertPreRegistration tablosunu, politikaları commit eden testlerin kilidini almadan okuyor. Bu dosyaya iki kilit eklendi (yalnız `tests/`). Düzeltilmiş dosya, politika değiştiren testle yarıştığında 3/3 ve kilit tutan bir yazıcıyla yarıştığında 19/19 yeşil. Düzeltme PR #472 (taslak, base `dev`) üzerinde CI'dan geçti: `build-and-test` ✓ (7m46s; önceki kırmızı iş), `cordis-worker` ✓, `e2e (1–4)` ✓, `e2e (heavy)` ✓, `e2e-gate` ✓ (run 46194366836). Merge edilmedi.

## Ne yapıldı

1. **Eski worktree temizliği.** `~/alan/wt/ng-400` ana repoda kayıtlı değildi (`git worktree list`'te yok), `.git` dosyası `//wsl.localhost/...` UNC gitdir'e işaret edip bozuktu. İçinde yalnızca ilk denemenin raporu vardı; yedeği alındı (`C:/Users/aslan/AppData/Local/Temp/claude/1fb71afc7fec9c71/e7ba3b83-f86e-44fa-99fe-1a2eb42767e7/scratchpad/NG-400-be-gnd-attempt1.md`). Dizin silindi, `worktree prune` ve `docker rm -f ng400-pg` (konteyner zaten yoktu) yapıldı.
2. **Yeni worktree.** `git fetch origin dev` → `origin/dev` = `302dfa929` (kart `9e9d1099` diyordu; dev bu arada PR #470 ile ilerledi). `git worktree add -B task/ng-400 ~/alan/wt/ng-400 origin/dev`, `pnpm install --frozen-lockfile` temiz geçti.
3. **FONBRIDGE-dev notu.** Kartın "4 commit'lenmemiş dosya" dediği dizinde gerçek içerik farkı yok: `git diff --stat` 0 satır (CRLF/mod farkı). Bu worktree'ye dokunulmadı.
4. **`.env` kullanılmadı, okunmadı, oluşturulmadı.** İzole DB `scripts/gate-isolated.sh` ile kuruldu.

## Ölçüm (ham çıktı özeti)

| Koşu | Sonuç |
|---|---|
| `gate:isolated` + `vitest run tests/public-intake-append-only.live.test.ts` | `Tests 19 passed (19)`, rc=0 |
| + `tests/rls-verify-system-scope-policy-set.live.test.ts` (ikisi birlikte) | `Test Files 2 passed (2)`, `Tests 27 passed (27)`, rc=0 |
| Tam `vitest run` (orijinal dosya, `302dfa92`) | `Test Files 652 passed \| 2 skipped (654)`, `Tests 9290 passed \| 68 skipped (9358)`, rc=0 |
| Dev push CI `302dfa92` (run 46190604053) | **failure**: `build-and-test` ✗, `e2e-gate` ✗, `cordis-worker` ✓ |
| Dev push CI `9e9d1099` (run 46160970343) | **failure**: aynı 9 test |
| `pnpm gate:isolated git push` (`3cd62081`, tam gate) | lint, typecheck, unit 9290 passed, RLS, e2e **749 passed**; push rc=0 |
| PR #472 CI (run 46194366836, `3cd62081`) | **pass**: `build-and-test`, `cordis-worker`, `e2e (1–4)`, `e2e (heavy)`, `e2e-gate` |

Dev CI `302dfa92` log'unda düşen dosya tek: `tests/public-intake-append-only.live.test.ts` (`1 failed | 651 passed | 2 skipped`), 9 test: `public-intake: UPDATE and DELETE…` (`expected +0 to be 1`), `platform-admin may UPDATE…` (`UPDATE under platform-admin: expected +0 to be 1`), NG-392 (b), (c), (d), (e), (P3), (P4), (f). Aynı 9 isim `9e9d1099` run'ında da vardı.

Yerel tam koşu (`302dfa92`) orijinal dosyayla geçti; yani hata yerelde zamanlamaya bağlı görünüyor, CI'da çıkıyor.

## Kök neden (ölçüm + yeniden üretim)

- `tests/helpers/expert-prereg-live-lock.ts` ve `tests/helpers/test-db-lock.ts` yorumları: `ExpertPreRegistration` üzerinde fabrika_app ile okuma/yazma yapan her dosya, `acquireExpertPreRegLiveLock()` (`EXPERT_DIRECTORY_POLICY_LOCK` dahil) ya da `PUBLIC_LEAD_TABLE_LOCK` tutmalı. NG-191 `expert_directory` politikası commit edildiğinde, o politika yerindeyken her SELECT 0 satır döndürür (INSERT geçer).
- `public-intake-append-only` dosyası bu kilitlerin hiçbirini almıyordu (import listesi yalnız `dotenv` ve `live-db-role`). Politika değiştiren dosyalar (`rls-verify-system-scope-policy-set`, expert-prereg dosyaları, public-lead dosyaları) aynı tabloda commit edilmiş DDL çalıştırdığında append-only testinin satır okumaları 0 dönüyor.
- **Yeniden üretim:** orijinal dosya + `create policy expert_directory on "ExpertPreRegistration" as restrictive for select using (false)` (kilitsiz, commit'li) → `Tests 9 failed | 10 passed (19)`. Düşen 9 test ve hata mesajları CI ile birebir aynı (`expected +0 to be 1`, `expected undefined to be 'pending'`, …).

## Düzeltme

`tests/public-intake-append-only.live.test.ts` (yalnız bu dosya, +17 satır):

- `beforeAll` (DB erişilebilir ve RLS rolü doğrulandıktan sonra): `holdTestDbLock(DATABASE_URL, PUBLIC_LEAD_TABLE_LOCK)`, sonra `acquireExpertPreRegLiveLock()` (sıra: PublicLead → seri anahtar → expert directory; hiçbir dosya bu sırayı ters almıyor).
- `afterAll`: kilitler ters sırayla bırakılır.
- Test mantığı, beklenen değerler ve assertion'lar değişmedi; testi gevşetme yok.

Düzeltilmiş dosyanın doğrulaması:

- Düzeltilmiş dosya + `rls-verify-system-scope-policy-set` (birlikte, izole DB, 3 ardışık koşu): her koşuda `Test Files 2 passed (2)`, `Tests 27 passed (27)`, rc=0.
- Kilit tutan yazıcı yarışı: bir betik `acquireExpertPreRegLiveLock()` ile kilidi alıp `expert_directory` restrictive politikasını commit ediyor, 8 sn tutup düşürüyor. Düzeltilmiş dosya aynı anda koşuldu: `Tests 19 passed (19)`, rc=0 (betik log'u: `policy committed`, `released`).
- `pnpm exec eslint tests/public-intake-append-only.live.test.ts` → rc=0; `pnpm typecheck` (`tsc --noEmit`) → rc=0.

## Değişen dosyalar

- `tests/public-intake-append-only.live.test.ts` (düzeltme)
- `docs/agent-results/NG-400-be-gnd-2.md` (bu rapor)
- `docs/agent-results/NG-400-be-gnd.md` (aynı içerik; görev metnindeki "KANIT" yolu)

Üretim kodu ve `prisma/rls.sql` değişmedi.

## Riskler

- Kilit sadece `DATABASE_URL` ortam değişkeninden okunuyor (`acquireExpertPreRegLiveLock` `process.env` kullanıyor). CI ve izole gate bunu veriyor; yalnız `.env` ile koşan bir yerel çalıştırma bu dosyanın `beforeAll`'ında hata verir. Diğer expert-prereg dosyalarıyla aynı davranış.
- Yerel tam koşuda 68 test atlandı (clamd/mailpit gibi dış bağımlılıklar). CI'daki live-skip kapısı bunları fail sayar; bu yerelde doğrulanmadı, push gate'i ve PR CI'ı görecek.
- `e2e-gate` (302dfa92) kırmızı; `e2e` job'u `skipped`. Muhtemelen `build-and-test`'in sonucu; ayrıca doğrulanmadı.
- Zamanlamaya bağlı hata: yerel 5 koşu (tek dosya, çift dosya ×3, tam koşu) yeşil kaldı; hatanın yeniden üretimi için politikanın yerinde olması gerekti. Düzeltme kilit disiplinini sağlıyor, ama CI'da yeniden üretim kanıtı henüz yok.

## Açık sorular

- Sonuç dosyası yolu iki yerde farklı geçiyor: `docs/agent-results/NG-400-be-gnd-2.md` (yeniden deneme metni) ve `docs/agent-results/NG-400-be-gnd.md` (KANIT satırı). İkisi de yazıldı; hangisinin tek kaynak olacağını lider belirlesin.

## Sonraki adım

1. Lider: PR #472 (taslak) için inceleme; merge yalnız onayla. Merge edilmedi.
2. Bu rapor dosyasının son hâli ayrı bir takip commit'iyle gönderildi (taslağın durumunu yansıtmak için); push yine `pnpm gate:isolated` ile.

## Definition of Done

- [x] Kök neden ölçümle raporda (orijinal dosya + restrictive politika → 9 test düşer, CI ile aynı isimler/mesajlar)
- [x] İki dosya birlikte 3/3 yeşil (düzeltilmiş dosya, 27/27 × 3)
- [x] Gate ve PR CI yeşil (`pnpm gate:isolated git push` rc=0; PR #472 CI 7/7 pass)
- [x] Platform beyanı: Linux (WSL2 Ubuntu 24.04). Düzeltilen test kodu platform yoluna bağlı değil (Postgres + vitest live); Windows/macOS'ta da aynı `tests/` kodu çalışır, ama bunlar koşulmadı.
