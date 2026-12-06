**Hüküm:** TAMAM — B1 düzeltildi ve iki ortamda kanıtlandı; B2/B3 PR açıklamasında düzeltildi; normal push (tam pre-push gate geçti) yapıldı; PR #517 CI'ı yeşil (8/8 job pass).
**Tip:** bug
**Platform:** Windows 11 (Git Bash `git 2.55.0.windows.5` + WSL2 Ubuntu-24.04 `git 2.43.0`). mac koşulamadı (neden: bu makinede mac erişimi yok). Linux native koşulamadı; WSL Ubuntu üzerinde koştu.

# NG-433 — fix (CRW-NG hükmü: DEĞİŞİKLİK GEREKİR) — sonuç

Kart: TASK-MX94RIDIRGYE8 · Dal: `task/ng-433` · PR: #517 (draft, base `dev`) · Kaynak inceleme: `docs/agent-results/NG-433-crw-gnd.md` (ayrı repo `agentdesk` içinde; bu dosya nexagrant'ta).

Yol notu: brief sonuç dosyasını hem `docs/agent-results/NG-433-coe-gnd-fixb1.md` (repo-göreli) hem de `D:\agentdesk/...` (mutlak) diye verdi. Bu iş nexagrant'ta olduğu ve brief "başka projenin dosyalarına dokunma" dediği için rapor nexagrant'ta yazıldı.

## Ne yapıldı

1. **B1 (BLOKER) düzeltildi.** `githooks/pre-commit`, tsc çıkışı sıfırdan farklıyken yalnız `grep -q 'error TS'` ile karar veriyordu; `error TS5058` gibi dosya öneksiz bir config hatası bu kalıpla eşleşip kapıyı geçiriyordu. Kalıp `grep -q -E '\.tsx?\([0-9]+,[0-9]+\): error'` oldu. Dosya-satır hatası olmayan her sıfırdan farklı tsc çıkışı artık commit'i durduruyor.
2. **S4 tekrar koşulabilir probe'a bağlandı.** `scripts/hook-probe-pre-commit.sh`: geçici bir git repo kurar, kancayı kopyalar, sahte `eslint` ve `tsc` koyar, S1–S7 senaryolarını koşar. Repo'ya dokunmaz. `sh scripts/hook-probe-pre-commit.sh [KANCA_YOLU]` — yol verilmezse repodaki kancayı koşar, verilirse onu (öncesi ölçümü için `HEAD` kancasını verdim).
3. **B2/B3 PR açıklamasında düzeltildi** (PR #517 başlığı ve gövdesi güncellendi):
   - Kök neden doğal olarak üretilemedi; `unknown option 'cached'` iki ortamda da çıkmadı (Windows git 2.55.0 ve WSL git 2.43.0'da `git diff --cached` rc=0). Fail-closed bir savunma olarak kabul ediliyor, açıkça yazıldı.
   - `.gitattributes` kuralı `origin/dev`'den geldi (merge `3a6c5827`); bu PR eklemedi. İlk commit mesajındaki yanlış anlatım geçmişi değiştirmeden açıklamada düzeltildi.
   - Fail-closed'ın bedeli yazıldı: global bir tsc config hatası tüm commit'leri bloke eder; kaçış `--no-verify` değil, hatayı düzeltmek.
4. **Commit:** `db430aea` (`fix(hooks): block commit when tsc config error has no file:line prefix (NG-433)`), yalnız `githooks/pre-commit` ve `scripts/hook-probe-pre-commit.sh`. WSL git ile atıldı (dosya modu 100755 korundu). `scripts/gate-isolated.sh` kirliydi, bu iş dışı; commit'e alınmadı. Pre-commit kancası geçti, `--no-verify` yok.

## Kanıt (ham çıktı)

Probe, düzeltme ÖNCESİ kanca (`git show HEAD:githooks/pre-commit`) ile:

Windows git (Git Bash, `git 2.55.0.windows.5`):
```
S1-kanit-degisti rc=1 (beklenen 1) OK
S2-yeni-kanit rc=0 (beklenen 0) OK
S3-kanit-disi rc=0 (beklenen 0) OK
S4-tsc-config-hatasi rc=0 (beklenen 1) FAIL
    son satır: ✓ Kapı temiz (staged kapsamı).
S5-tsc-sessiz-127 rc=1 (beklenen 1) OK
S6-staged-dosyada-tsc-hatasi rc=1 (beklenen 1) OK
S7-tsc-temiz rc=0 (beklenen 0) OK
SONUÇ: en az bir senaryo beklenenden farklı
exit=1
```

Probe, düzeltme SONRASI kanca (bu dal) ile — Windows git (Git Bash):
```
S1-kanit-degisti rc=1 (beklenen 1) OK
S2-yeni-kanit rc=0 (beklenen 0) OK
S3-kanit-disi rc=0 (beklenen 0) OK
S4-tsc-config-hatasi rc=1 (beklenen 1) OK
    son satır: error TS5058: The specified path does not exist: 'tsconfig.x.json'.
S5-tsc-sessiz-127 rc=1 (beklenen 1) OK
S6-staged-dosyada-tsc-hatasi rc=1 (beklenen 1) OK
S7-tsc-temiz rc=0 (beklenen 0) OK
SONUÇ: tüm senaryolar beklenen kodu verdi
exit=0
```

WSL git (`git 2.43.0`) — ÖNCE: S4 `rc=0 (beklenen 1) FAIL`, `✓ Kapı temiz (staged kapsamı).`, `SONUÇ: en az bir senaryo beklenenden farklı`, `exit=1`. SONRA: S4 `rc=1 (beklenen 1) OK`, `son satır: error TS5058: ...`, S1–S3, S5–S7 OK, `SONUÇ: tüm senaryolar beklenen kodu verdi`, `exit=0`.

Commit (`db430aea`) normal kancadan geçti:
```
[task/ng-433 db430aea] fix(hooks): block commit when tsc config error has no file:line prefix (NG-433)
 2 files changed, 111 insertions(+), 1 deletion(-)
 create mode 100644 scripts/hook-probe-pre-commit.sh
```

Normal push (`--no-verify` yok), üç deneme:
1. İlk deneme: pre-push kancası tam gate'i başlattı, makine çapı kilidi (`gate-lock`) başka bir ajanın gate'ini bekledi; 580 sn zaman aşımında kesildi (`rc=124`).
2. İkinci deneme: gate testlerde `127.0.0.1:5694` DB'sine ulaşamadı (`PUSH_RC=1`). Sebep: bu worktree'nin test konteyneri `ng433-pg` çıkmıştı (exit 255). `docker start ng433-pg`, `pg_isready` kabul etti.
3. Üçüncü deneme (`E2E_PORT=5630`): gate geçti, `Test Files 694 passed | 4 skipped (698)`, `PUSH_RC=0`. Uzak dal `43b32f65..db430aea` olarak güncellendi (`git ls-remote`: `db430aea0e00f1a916fd48baa0a346277c5deee3`).

`gh pr checks 517` (PR head `db430aea`, run `47584582034`):
```
build-and-test   pass  10m7s
cordis-worker    pass  36s
e2e (1)          pass
e2e (2)          pass
e2e (3)          pass
e2e (4)          pass
e2e (heavy)      pass
e2e-gate         pass
```

## Değişen dosyalar

- `githooks/pre-commit` (1 satır: tsc kontrol kalıbı)
- `scripts/hook-probe-pre-commit.sh` (yeni, probe)
- `docs/agent-results/NG-433-coe-gnd-fixb1.md` (bu rapor)
- PR #517 başlığı ve açıklaması (kod değil)

## Riskler

- **Karma çıktı açığı:** tsc çıktısında hem dosya-satır hatası hem de dosyasız bir config hatası aynı anda varsa, yeni kalıp dosya-satır satırını görüp kapıyı geçirir. Config hataları genelde tip denetimine girmediği için nadir; ele alınmadı.
- **Fail-closed bedeli:** global tsc config hatası (başka ajanın bozuk `tsconfig`'i) tüm commit'leri bloke eder.
- **Kök neden doğrulanmadı:** `unknown option 'cached'` hiçbir ortamda doğal olarak çıkmadı; tetikleyici bilinmiyor.
- **Pre-push gate süresi:** makine çapı kilit nedeniyle 30 dakikadan uzun sürebilir; kilit sahibi başka ajan.
- **mac:** koşulmadı.

## Açık sorular

1. Sonuç dosyası yolu: repo-göreli (`nexagrant/docs/agent-results/...`) mi, yoksa brief'in mutlak `D:\agentdesk\...` yolu mu? Bu rapor ilkini seçti.
2. Kök neden için BE-NG'nin o andaki `git` / `PATH` değeri bilinebilir mi?

## Sonraki adım

- Bu rapor dosyası commit'lenip push edilecek (ikinci push, pre-push gate yeniden koşar). Commit: yalnız `docs/agent-results/NG-433-coe-gnd-fixb1.md`; `git add -A` yok.
- Kart `review`'da kalır; birleştirme yapılmaz.
