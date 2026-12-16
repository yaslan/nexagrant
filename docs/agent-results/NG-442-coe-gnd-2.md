# NG-442 — pre-commit: karışık tsc çıktısında config hatası commit'i durdursun (coe-gnd, 2. kanıt dosyası)

Bu dosya `NG-442-coe-gnd.md` (ilk rapor, gate çalıştırılmadan yazıldı) yerine geçer. İlk dosya değiştirilmedi.

## Hüküm
Değişiklik doğrulandı: karışık tsc çıktısında dosyasız config hatası (TS5058/TS5083) artık commit'i durduruyor; S1–S9 probe senaryoları beklenen kodları veriyor; tam `pnpm gate` yeşil (`GATE_EXIT=0`). Push ve draft PR henüz yapılmadı (aşağıda).

## Ne yapıldı
- `githooks/pre-commit`: tsc çıktısında dosya-satır öneki (`file.ts(N,M): error`), girintili devam satırı, `Found N errors` özeti ve boş satır dışında kalan her satır "dosyasız/config hatası" sayılıyor ve commit durduruluyor (fail-closed). Blok, TSC_RC kontrolünden sonra, MINE/THEIRS sınıflandırmasından önce eklendi.
- `scripts/hook-probe-pre-commit.sh`: sahte tsc'ye `othersmulti` ve `mixed` modları eklendi; S8 (karışık: dosya hatası + TS5058 → beklenen rc=1) ve S9 (başkasının çok satırlı hatası → beklenen rc=0) senaryoları eklendi.
- Değişiklik yalnız iki dosyada; branch'te (`origin/dev...HEAD`) başka dosya yok.

## Kanıt (ham çıktı)

### A. Probe, WSL (Ubuntu 24.04), worktree `/home/aslan/alan/ng-442`
```
S1-kanit-degisti rc=1 (beklenen 1) OK
S2-yeni-kanit rc=0 (beklenen 0) OK
S3-kanit-disi rc=0 (beklenen 0) OK
S4-tsc-config-hatasi rc=1 (beklenen 1) OK
    son satır: error TS5058: The specified path does not exist: 'tsconfig.x.json'.
S5-tsc-sessiz-127 rc=1 (beklenen 1) OK
S6-staged-dosyada-tsc-hatasi rc=1 (beklenen 1) OK
S7-tsc-temiz rc=0 (beklenen 0) OK
S8-karisik-dosya-ve-ts5058 rc=1 (beklenen 1) OK
    son satır: error TS5058: The specified path does not exist: 'tsconfig.x.json'.
S9-baskasinin-cok-satirli-hatasi rc=0 (beklenen 0) OK
SONUÇ: tüm senaryolar beklenen kodu verdi
PROBE_RC=0
```

### B. Probe, Windows Git Bash (MINGW64_NT-10.0-26300)
Aynı çıktı: S1–S9 hepsi `OK`, `SONUÇ: tüm senaryolar beklenen kodu verdi`, `PROBE_RC=0`.

### C. Gerçek tsc (5.9.3, repo sürümü, WSL) + gerçek `git commit`: eski vs yeni kanca
```
===== ONCE origin/dev kancası =====
⚠ Ağaçta senin OLMAYAN typecheck hataları var (başka bir ajan yazıyor olabilir):
a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.
  Bunlar commit'ini engellemiyor.
✓ Kapı temiz (staged kapsamı).
[ONCE origin/dev kancası] git commit rc=0
    (kanca çıktısında TS5083 satırı YOK — gizlenmiş)
===== SONRA task/ng-442 kancası =====
✗ Commit durduruldu: tsc dosya-satır öneki OLMAYAN hata üretti (config/genel hata; hangi dosyaya ait olduğu belirsiz):
error TS5083: Cannot read file '/tmp/tmp.VtNsIAW4Eo/missing-base.json'.
[SONRA task/ng-442 kancası] git commit rc=1
```
Eski kanca karışık çıktıda commit'i geçiriyordu (`rc=0`); yeni kanca durduruyor (`rc=1`).

### D. Tam `pnpm gate` (WSL, izole DB `fabrika_test_ng442` @127.0.0.1:5602, `E2E_PORT=3210`)
Son satırlar (log: `/home/aslan/ng442-gate.log`):
```
 Test Files  698 passed | 4 skipped (702)
      Tests  9973 passed | 76 skipped (10049)
✅ Öksüz alarm yok: her açık alarm ya bir tenant adı taşımıyor ya da yaşayan bir tenant'ı gösteriyor.
GATE_EXIT=0
```

### E. Ara koşu (düzeltildi, koda dokunulmadı)
İlk tam gate (`/home/aslan/ng442-gate-run1.log`) `GATE_EXIT=1` ile bitti: 2 test dosyası kırmızı.
- `tests/pre-push-hook.test.ts`: `git rev-parse HEAD` → `fatal: not a git repository: //wsl.localhost/.../FONBRIDGE/.git/worktrees/ng-442`
- `src/modules/m8/server/schema-contract.test.ts` › "reads the git index, not the working tree": `git ls-files answered nothing`
Kök neden: WSL içindeki `ng-442/.git` dosyası Windows UNC yolunu (`//wsl.localhost/...`) gösteriyor; WSL git bu yolu okuyamıyor. Ortam sorunu, kod sorunu değil. Testleri gevşetmedim. Geçici olarak `.git` işaretçisi WSL yerel yoluna çevrilip gate yeniden koşuldu (yukarıda D), ardından orijinal içerik geri yazıldı (`gitdir: //wsl.localhost/Ubuntu-24.04/home/aslan/alan/FONBRIDGE/.git/worktrees/ng-442`).

## Değişen dosyalar
- `githooks/pre-commit` (+16)
- `scripts/hook-probe-pre-commit.sh` (+18)
- `docs/agent-results/NG-442-coe-gnd-2.md` (bu dosya)
- `docs/agent-results/NG-442-coe-gnd.md` (commit c0fe034c'de; değiştirilmedi)

## Riskler
- Kanca yalnız tsc'nin `file(N,M): error` biçimine ve `Found N error(s)` özetine dayanıyor; tsc çıktı biçimi değişirse satırlar yanlış sınıflanabilir (fail-closed: belirsiz satır commit'i durdurur, yani yanlış-pozitif olabilir).
- Yanlış-pozitif riski: dosyasız ama tsc'nin farklı bir uyarı biçimi (ör. çok satırlı başlık) üretirse commit durabilir; S9 bunu kısmen kapsıyor.
- Gate ortamı: worktree'lerde `.git` işaretçisi UNC yolu kullanıyorsa WSL'de `tests/pre-push-hook.test.ts` ve `schema-contract.test.ts` kırılır. Bu NG-442 dışı, worktree kurulum sorunu.
- Mode-only git gürültüsü (Windows tarafı, `core.fileMode`) worktree'de görünüyor; içerik farkı yok.

## Açık sorular
- Kart metninde kanıt yolu `D:\agentdesk\docs\agent-results\...` ile proje reposu `docs/agent-results/...` çelişiyor. Bu dosya proje reposuna yazıldı; kullanıcı doğrulamalı.
- macOS: bu ortamda mac yok; mac üzerinde probe/gate koşulmadı.

## Sonraki adım
1. `git push -u origin task/ng-442` (`--no-verify` YOK; pre-push kancası tam gate'i koşturacak).
2. Draft PR, base `dev`, merge yok; açıklamada platform beyanı ve PR #517 N2/N3 notu.
3. `gh pr checks` ile CI yeşilini izle; yeşilse kart `review`, CRW ONAY beklenir.

## Platform beyanı
Bu kanıt Windows (Git Bash, MINGW64) ve WSL (Ubuntu 24.04) üzerinde koşuldu; macOS'ta koşulamadı (ortamda mac yok).
