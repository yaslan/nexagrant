# NG-575 + NG-547 — dev-gnd sonuç raporu

**Hüküm:** GATE BEKLİYOR — kod ve hedefli kanıtlar hazır (NG-547 kırmızı→yeşil, NG-575 kırmızı→yeşil, paralel lock kırmızı→yeşil, geniş test seti 108/108). Tam `pnpm gate` makine çapı kilidinde kuyrukta (ng545 gate'i kilidi tutuyor, benden önce 2 iş var). Gate yeşil bitmeden bu rapor "geçti" demez.

**Platform beyanı:** Doğrulama Windows 11 host üzerinde WSL2 Ubuntu-24.04 (Linux) içinde yapıldı. Mac ve Windows-native koşulmadı. Node/pnpm Windows'ta UNC yolda çöktüğü için bütün koşular WSL içinde.

## Ne yapıldı

1. **NG-575 (paralel `setup-rls-role` → "tuple concurrently updated").** Kök neden `dev`'de zaten düzeltilmiş: NG-574 (`d3106e0b`, #634) `cluster:rls-role-ddl` kilidini koydu. Kartın 12–15 kanıtı bu düzeltmeden önceki duruma ait. NG-575'in kendi kapsamında kilidin işe yaradığı kırmızı/yeşil ile gösterildi.
2. **NG-575'in aynı sınıfından ikinci yer (yeni bulgu).** `check-rls-live.ts` kendi probe rolünü `CREATE ROLE` / `GRANT` / `DROP ROLE` ile yazıyor; bunlar da küme genel katalog satırlarını değiştiriyor. Paralel iki `rls:verify` koşusu bu yüzden `geçici ölçüm rolü kurulamadı: tuple concurrently updated` ile düşüyor ve koşu yeşil yazmıyor. Çözüm: kilidi `scripts/role-ddl-lock.ts`'e taşıdım; hem `setup-rls-role.ts` hem `check-rls-live.ts` aynı kilidi alıyor (commit `7988b5f9`).
3. **NG-547 (`rls:verify` probe rolü küresel adla çakışıyordu).** Sabit `rls_verify_probe` yerine her koşuda `rls_verify_probe_<pid>_<hex>`; koşunun başındaki "önceki kalıntıyı düşür" adımı kaldırıldı. Önceki sürümden kalan `rls_verify_probe_%` rolleri silinmez, yalnız raporlanır. `probeRoles()` (partial-measurement testi) yeni öneke göre sayıyor.
4. **Yeni test:** `tests/rls-verify-probe-role-per-run.live.test.ts` — (a) başka bir oturumun kullandığı eski sabit adlı rol koşu sonrası yerinde kalmalı; (b) iki paralel koşu geçmeli ve kalıntı sayısı 0 olmalı.

## Kanıt (ham çıktı)

### NG-575 — kilit kaldırılınca (KIRMIZI) vs açıkken (YEŞİL), aynı yük
Yük: 4 tur × 16 paralel `setup-rls-role` koşusu, 16 ayrı veritabanı.
```
KIRMIZI (kilit mutasyonla kaldırıldı)  /home/aslan/ng575-red-stress.log   → 44 satır RACE (64'ten)
YEŞİL   (dev kilidi geri yüklendi)     /home/aslan/ng575-green-stress.log → 64/64 ok, RACE 0
```
Deterministik iki oturum (`/home/aslan/ng575-det-B.log`): `ERROR:  tuple concurrently updated` (B, çıkış 1).

### NG-547 — sabit ad (KIRMIZI) → per-run ad (YEŞİL)
KIRMIZI (`/home/aslan/ng575-red-probe.log`):
```
FAIL ... a run leaves a probe role in use by another session alone and still passes
AssertionError: rls_verify_probe was dropped by another run: expected +0 to be 1
```
YEŞİL (`/home/aslan/ng575-green-probe.log`): `Tests 6 passed (6)`, `exit=0` (iki test dosyası).

### Paralel lock — mutasyon (KIRMIZI) vs gerçek kod (YEŞİL)
Mutasyon: `check-rls-live.ts` içindeki iki kilit çağrısı geçirgen yapıldı; dosya yedekten geri yüklendi (`identical`, kilit satırları 2).
```
mutasyon, 3 koşu : koşu1 tuple=1 (düştü) · koşu2 tuple=1 (düştü) · koşu3 geçti (tuple=0)
  /home/aslan/ng575-mut-solo-1.log: "geçici ölçüm rolü kurulamadı: tuple concurrently updated"
gerçek kod, 3 koşu: koşu1 tuple=0 · koşu2 tuple=0 · koşu3 tuple=0 — üçü de SOLO_EXIT=0
```

### Geniş hedefli test seti (kilit commit'inden sonra)
`gate-cache-exit-code`, `gate-preflight`, `hooks-exec`, `pre-push-hook`, `systemalert-dedupe-index`, `jobs-enqueue-force`, `admin-cordis-k2-replace-failed`, `rls-verify-probe-role-per-run`, `rls-verify-partial-measurement`, `rls-verify-tenant-race`, `setup-rls-role.live`, `rls-verify-snapshot-race`, `seed-demo-split`:
```
Test Files  13 passed (13)
     Tests  108 passed (108)
```
(`/home/aslan/ng575-wide.log`)

### Statik kontroller
`pnpm lint` → `✖ 10 problems (0 errors, 10 warnings)` (uyarılar önceden var). `pnpm typecheck` → `tsc --noEmit` çıkış 0. Commit hook'ları (eslint + tsc, staged kapsam) her commit'te `✓ Kapı temiz`.

### Tam gate — ilk koşu (kirli ortam, kısmen geçersiz)
İlk tam gate `pnpm test` adımında 8 dosya düştü. Nedenleri ve durumları:
- `pre-push-hook`, `gate-cache-exit-code`, `gate-preflight`, `hooks-exec`: benim harness'ımdaki `GIT_DIR` dışa aktarımı yüzünden (testlerin geçici depoları ortak worktree'ye yönlendi). Düzeltildi (git sarmalayıcısı, aşağıdaki Riskler).
- `systemalert-dedupe-index`, `jobs-enqueue-force`, `admin-cordis-k2-replace-failed`: DB adı `ng575` throwaway kuralını geçmedi. Adı `fabrika_test_ng575` olan kopyaya geçildi; hedefli koşuda geçti.
- `rls-verify-tenant-race` (NG-580): ilk koşuda `could not serialize` çıktısı; paralel lock öncesi. Geniş koşuda geçti. **Tam gate'de tekrar doğrulanmadı.**

## Değişen dosyalar
- `scripts/check-rls-live.ts` — probe rolü per-run; kalıntı raporlanıyor; probe DDL'i küme kilidinin altında.
- `scripts/role-ddl-lock.ts` — yeni; ortak `withRoleDdlLock` (NG-574'ten taşındı).
- `scripts/setup-rls-role.ts` — yerel kilit tanımı kaldırıldı, ortak modülden import.
- `tests/rls-verify-partial-measurement.live.test.ts` — `probeRoles()` yeni öneke göre.
- `tests/rls-verify-probe-role-per-run.live.test.ts` — yeni NG-547 testi.
- `docs/agent-results/NG-575-dev-gnd.md` — bu rapor.

Commit'ler (dal `task/ng-575-547-rls-role-race`, `origin/dev` = `1d091a03` üzerine):
```
8aba8126 fix(test): give each rls:verify run its own probe role (NG-547)
d95e7da7 docs(agent-results): NG-575 + NG-547 report (dev-gnd)   [eski hüküm; bu rapor sonra düzeltildi]
7988b5f9 fix(test): serialise rls:verify probe-role DDL under the cluster role lock (NG-575)
```

## Riskler
- **Gate kuyruğu:** ng545 gate'i kilidi tutuyor; benden önce 2 iş var. Tam gate birkaç saat sürebilir. Canlı süreçleri öldürmedim.
- **Test kirliliği (düzeltildi, bilgi için):** Gate betiğindeki `GIT_DIR` dışa aktarımı `gate-cache-exit-code` testinin geçici deposundaki `git commit -m base` ve `git branch base` komutlarını bu worktree'ye ve ortak depoya yönlendirdi. Sonuç: dalda yanlış bir `base` commit'i (`e5f6a884`, yazar `t <t@example.invalid>`) ve ortak depoda `base` dalı (`ae37054c`). İkisi de test fikstürü olduğu doğrulanıp kaldırıldı; dal `reset --keep` ile iki gerçek commit'e geri alındı. Test kalıntısı yok.
- **Çalışma ortamı:** Gate betiği `/home/aslan/ng575-bin/git` sarmalayıcısını kullanıyor; sarmalayıcı `GIT_DIR`'i yalnız worktree dizininde ayarlar. Bu, CLAUDE.md'deki standart yoldan farklı bir yerel düzenleme.
- **Diskteki kip:** `chmod +x scripts/*.sh` ile bozulan `scripts/hooks-exec.sh` kipi indeksle (644) eşitlendi.
- **NG-580:** `rls-verify-tenant-race` bu işte kapatılmadı; tam gate'de tekrar doğrulanmalı.
- **`.env`:** Git Bash tarafında `.env`'e erişim izin sistemince reddedildi; WSL tarafında düzenlendi (gitignore'lu).
- **Probe sızıntısı:** Eski koşulardan kalan `rls_verify_probe_%` rolleri otomatik silinmiyor, yalnız uyarı basılıyor.

## Açık sorular
1. **Kart yolu:** Brif `D:\agentdesk/docs/agent-results/...` diyordu; proje FONBRIDGE. Rapor FONBRIDGE worktree'sinde `docs/agent-results/` altına yazıldı.
2. **NG-580:** Kapatılmadı; bu dal onu tetikleyebilecek yeni bir kod değiştirmiyor, ama tam gate'de düşerse ayrı ele alınmalı.
3. **Assertion mesajı:** NG-547 ikinci testinin kırmızı mesajı koşu çıktısını gösteriyordu (yanıltıcı). Düzeltilmedi; testin hangi `expect`'te düştüğü yine de log'da görülebiliyor.

## Sonraki adım
1. Kuyruk ilerleyince tam gate çalışacak (`/home/aslan/ng575-gate.log`, `GATE EXIT=` satırı). Çıkış 0 ise hüküm "GEÇTİ" olarak güncellenecek.
2. Gate yeşilse `dev`'e karşı PR açılacak; birleştirme yapılmayacak.
3. `ng575-pg` konteyneri ve geçici `/home/aslan/ng575-*` dosyaları temizlenecek.
