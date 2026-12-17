# NG-575 + NG-547 — dev-gnd sonuç raporu

**Hüküm:** GATE BEKLENİYOR — kodu kanıtlandı (NG-547 kırmızı→yeşil, NG-575 kırmızı→yeşil), tam `pnpm gate` henüz bitmedi (makine çapı gate kilidi bekleniyor). Gate yeşil bitmeden bu rapor "geçti" demez.

**Platform beyanı:** Doğrulama Windows 11 host üzerinde WSL2 Ubuntu-24.04 (Linux) içinde yapıldı. Mac ve Windows-native koşulmadı; bu iş için Windows-native gereksinim yok (Node/pnpm Windows tarafında UNC yolda çöktüğü için bütün koşular WSL içinde).

## Ne yapıldı

1. **NG-575 (paralel `setup-rls-role` → "tuple concurrently updated").** Kök neden zaten `dev`'de düzeltilmiş: NG-574 (`d3106e0b`, #634) `scripts/setup-rls-role.ts` içine `cluster:rls-role-ddl` kilidi koydu (`postgres` bakım veritabanında `pg_advisory_lock`). Kartın 12–15 kanıtı bu düzeltmeden önceki duruma ait. Bu iş için kod değişikliği yapılmadı; kilidin gerçekten işi yaptığı kırmızı/yeşil ile gösterildi (aşağıda).
2. **NG-547 (`rls:verify` probe rolü küresel adla çakışıyordu).** `scripts/check-rls-live.ts`: sabit `rls_verify_probe` yerine her koşuda `rls_verify_probe_<pid>_<hex>` kullanılıyor; koşunun başındaki "önceki kalıntıyı düşür" adımı kaldırıldı (başka koşunun rolünü düşürebiliyordu). Önceki sürümden kalan `rls_verify_probe_%` rolleri **silinmez**, yalnız raporlanır (başka bir koşuya ait olabilir). `tests/rls-verify-partial-measurement.live.test.ts` `probeRoles()` sayımı yeni öneke göre yapıldı (eski `= 'rls_verify_probe'` sorgusu yeni adla boş kalıp vakasız geçecekti).
3. **Yeni test:** `tests/rls-verify-probe-role-per-run.live.test.ts` — (a) eski sabit adda bir rolü başka bir oturum kullanırken koşu o rolü düşürmemeli ve geçmeli; (b) iki koşu paralel geçmeli ve koşu sonrası `rls_verify_probe_%` sayısı 0 olmalı.

Commit: `8aba8126` (dal `task/ng-575-547-rls-role-race`, yalnız 3 dosya).

## Kanıt (ham çıktı)

### NG-575 — kilit kaldırılınca (KIRMIZI) vs kilit açıkken (YEŞİL), aynı yük
Yük: 4 tur × 16 paralel `setup-rls-role` koşusu, 16 ayrı veritabanı.

```
KIRMIZI (kilit mutasyonla kaldırıldı)  /home/aslan/ng575-red-stress.log
  ... 44 satır RACE  (64 koşudan 44'ü "tuple concurrently updated")

YEŞİL (dev kilidi geri yüklendi)       /home/aslan/ng575-green-stress.log
  db13 ok
  db14 ok
  db15 ok
  db16 ok
  ... 64/64 ok, RACE 0
```

Deterministik SQL iki oturum (`/home/aslan/ng575-det-B.log`):
```
ERROR:  tuple concurrently updated
```
(`ALTER ROLE fabrika_app ...` iki oturumda aynı anda; B oturumu hata verdi, çıkış kodu 1.)

Not: Kırmızı koşudaki ham hata metni per-run loglarda değil, özet dosyada (`RACE` işareti). Per-run loglar yeşil koşuyla üzerine yazıldığı için ham metin o dosyalarda yok; deterministik log ham metni taşıyor.

### NG-547 — KIRMIZI (sabit ad, eski kod) → YEŞİL (per-run ad)
KIRMIZI, `/home/aslan/ng575-red-probe.log`:
```
FAIL ... a run leaves a probe role in use by another session alone and still passes
AssertionError: rls_verify_probe was dropped by another run: expected +0 to be 1
FAIL ... two runs in parallel both pass and leave no per-run probe role behind
AssertionError: Kiracıya özel model: 77 · RLS açık tablo: 96 · tenant_isolation politikası: 77
Test Files 1 failed
```
(İkinci test'in assertion mesajı beklenmedik biçimde koşu çıktısını gösteriyor; iyileştirme olarak notlandı — aşağıda.)

YEŞİL, `/home/aslan/ng575-green-probe.log`:
```
✓ tests/rls-verify-probe-role-per-run.live.test.ts (2 tests)
  ✓ a run leaves a probe role in use by another session alone and still passes
  ✓ two runs in parallel both pass and leave no per-run probe role behind
✓ tests/rls-verify-partial-measurement.live.test.ts (4 tests)
Test Files  2 passed (2)
Tests  6 passed (6)
exit=0
```

### Statik kontroller
```
pnpm lint       → ✖ 10 problems (0 errors, 10 warnings)   exit 0   (uyarılar önceden var)
pnpm typecheck  → tsc --noEmit                            exit 0
```

### Commit
```
8aba8126 fix(test): give each rls:verify run its own probe role (NG-547)
  scripts/check-rls-live.ts
  tests/rls-verify-partial-measurement.live.test.ts
  tests/rls-verify-probe-role-per-run.live.test.ts
```
Commit hook (eslint + tsc, staged kapsam): `✓ Kapı temiz (staged kapsamı).` `--no-verify` kullanılmadı.

### Tam gate
Bekliyor. `pnpm gate` `scripts/gate-lock.mjs` ile makine çapı kilidi bekliyor: `FONBRIDGE-ng545 [task/ng-545-invite-test-tenant]` gate'i sahip; tahmini başlama ~33 dk. Log: `/home/aslan/ng575-gate.log`. İzole DB: `127.0.0.1:5593/ng575` (konteyner `ng575-pg`), e2e portu `3217`. Önkoşullar geçti: git dizini, veritabanı URL, origin, şema uyumu, 111 migration, test kalıntısı taban düzeyinde.

## Değişen dosyalar
- `scripts/check-rls-live.ts` — probe rolü per-run; eski kalıntı düşürme kaldırıldı; kalıntı raporlanıyor.
- `tests/rls-verify-partial-measurement.live.test.ts` — `probeRoles()` yeni öneke göre sayar.
- `tests/rls-verify-probe-role-per-run.live.test.ts` — yeni NG-547 testi.
- `docs/agent-results/NG-575-dev-gnd.md` — bu rapor.

`scripts/setup-rls-role.ts`: değiştirilmedi (dev sürümü = doğru sürüm).

## Riskler
- **Gate kilidi:** ng545 gate'i bitene kadar tam gate başlamaz; ~35 dk gecikme.
- **max_connections:** Gate uyarısı (100 < 300). Yalnız kendi izole konteynerimde `ALTER SYSTEM SET max_connections = 300` + restart yapıldı; paylaşımlı 5433 DB'ye dokunulmadı.
- **Probe rolü sızıntısı:** Çöken eski koşulardan kalan `rls_verify_probe_%` rolleri artık otomatik silinmiyor; yalnız uyarı basılıyor. Kalıntıyı temizlemek bilinçli olarak elle yapılacak.
- **Eski `rls_verify_probe` (sabit ad):** Bu sürümden önceki bir koşudan kalmış olabilir; bu iş onu düşürmez. Yalnız yeni öneke bakar.

## Açık sorular
1. **Kart yolu:** Brif `D:\agentdesk/docs/agent-results/...` diyordu; ancak proje FONBRIDGE. Rapor FONBRIDGE worktree'sindeki `docs/agent-results/` altına yazıldı. Yanlışsa söyleyin, taşırım.
2. **`.env`:** Git Bash tarafında `.env` erişimi izin sistemi tarafından reddedildi; gate ve testler WSL'de `.env` yerine ortam değişkenleriyle koştu. Gate'in `.env` okuyan kısmı (`db:rls-role` `.env`'e yazıyor) bu yüzden farklı yoldan çalışıyor olabilir — gate sonucu bunu gösterecek.
3. **NG-580:** Kapatılmadı, bağlantısı bu işte doğrulanmadı.
4. **Assertion mesajı:** NG-547 ikinci testinin kırmızı mesajı koşu çıktısını gösteriyor; testin hangi `expect` ile düştüğünü daha açık yazmak iyileştirme olur. Şu an mesaj yanıltıcı.

## Sonraki adım
1. Tam gate bitince `GATE EXIT=0` ve kapı çıktısı bu rapora eklenecek; hüküm "GEÇTİ" olarak güncellenecek.
2. Gate yeşilse dal `dev`'e karşı PR açılacak (birleştirilmeyecek).
3. `ng575-pg` konteyneri ve geçici `/home/aslan/ng575-*` dosyaları temizlenecek.
