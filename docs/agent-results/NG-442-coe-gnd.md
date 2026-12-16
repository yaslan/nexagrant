# NG-442 — pre-commit: dosya-satır öneksiz tsc hatası commit'i durdursun

**Görev:** TASK-MXB6D3UONGUGY · **Ajan:** coe-gnd · **Dal:** `task/ng-442` (`origin/dev` = `f39c47bc` tabanlı)
**Takip:** NG-433 / PR #517 (zaten `dev`'e birleşmiş, `MERGED` 2026-12-06 07:43Z) — CRW N1

## Hüküm

**GEÇTİ (kanıtlı).** `githooks/pre-commit` artık dosya-satır öneki olmayan her tsc çıktı satırında commit'i durduruyor. Probe S8 (dosya hatası + TS5058 karışık) `origin/dev` kancasında `rc=0` (ihlal), düzeltilmiş kancada `rc=1` veriyor. S1–S7 regresyonsuz; yeni S9 (başkasının çok satırlı dosya hatası → geçer) ekli. Gerçek `tsc` (5.9.3) ile üretilen karışık çıktıda da aynı ayrım doğrulandı.

## Ne yapıldı

1. `githooks/pre-commit`: tsc çıktısından şu satırlar DIŞINDAKİ her boş olmayan satır `UNATTRIBUTED` sayılıp kapıyı durduruyor:
   - `dosya.ts(satır,sütun): error ...` (dosya-satır hatası),
   - girintili devam satırları (`^[[:space:]]`),
   - `Found N error(s) ...` özeti,
   - boş satır.
   Fail-closed: tanınmayan her satır bloklar. Dosya-satır hatalarının mevcut `MINE`/`THEIRS` mantığı aynen korundu.
2. `scripts/hook-probe-pre-commit.sh`: `mixed` (S8) ve `othersmulti` (S9) sahte tsc modları + S8/S9 senaryoları eklendi. Diğer senaryolara dokunulmadı.
3. Gerçek `tsc` ile uçtan uca doğrulama (WSL, aşağıda).

Değişen dosyalar: `githooks/pre-commit` (+16), `scripts/hook-probe-pre-commit.sh` (+18), `docs/agent-results/NG-442-coe-gnd.md` (bu dosya). Başka kapı dosyasına dokunulmadı.

## Kanıt (ham çıktı)

### A. Probe — ÖNCE (`origin/dev` kancası), Git Bash
Komut: `git show origin/dev:githooks/pre-commit > pre-commit.before; sh scripts/hook-probe-pre-commit.sh <pre-commit.before>`

```
S1-kanit-degisti rc=1 (beklenen 1) OK
S2-yeni-kanit rc=0 (beklenen 0) OK
S3-kanit-disi rc=0 (beklenen 0) OK
S4-tsc-config-hatasi rc=1 (beklenen 1) OK
    son satır: error TS5058: The specified path does not exist: 'tsconfig.x.json'.
S5-tsc-sessiz-127 rc=1 (beklenen 1) OK
S6-staged-dosyada-tsc-hatasi rc=1 (beklenen 1) OK
S7-tsc-temiz rc=0 (beklenen 0) OK
S8-karisik-dosya-ve-ts5058 rc=0 (beklenen 1) FAIL
    son satır: ✓ Kapı temiz (staged kapsamı).
S9-baskasinin-cok-satirli-hatasi rc=0 (beklenen 0) OK
SONUÇ: en az bir senaryo beklenenden farklı
```
(WSL'de öncesi: `PROBE_RC=1`, `S8-karisik-dosya-ve-ts5058 rc=0 (beklenen 1) FAIL` — aynı sonuç.)

### B. Probe — SONRA (bu dal), Windows Git Bash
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
(exit 0)
```

### C. Probe — SONRA, WSL Ubuntu 24.04 (kernel 6.18.58.1-microsoft-standard-WSL2)
Birebir B ile aynı çıktı; `SONUÇ: tüm senaryolar beklenen kodu verdi`, `PROBE_RC=0`.

### D. Gerçek `tsc` ile karışık çıktı (WSL, `/home/aslan/alan/FONBRIDGE-dev/node_modules/.bin/tsc`, TypeScript 5.9.3)
`tsconfig.json` = `{"extends":"./missing-base.json","include":["src"]}`, `src/a.ts` = `export const a: string = 1;`:
```
error TS5083: Cannot read file '/mnt/c/.../scratchpad/tsc-real/missing-base.json'.
src/a.ts(1,14): error TS2322: Type 'number' is not assignable to type 'string'.
EXP1_RC=2
```
Uçtan uca kanca koşusu (geçici git repo; staged = `src/b.ts`, hata `src/a.ts`'de → "başkasının"; sahte eslint, gerçek tsc sarmalayıcısı):

ESKİ kanca (`origin/dev`):
```
→ tsc --noEmit (proje geneli, yalnız staged dosyalar bloke eder)
⚠ Ağaçta senin OLMAYAN typecheck hataları var (başka bir ajan yazıyor olabilir):
src/a.ts(1,14): error TS2322: Type 'number' is not assignable to type 'string'.
  Bunlar commit'ini engellemiyor.
✓ Kapı temiz (staged kapsamı).
E2E_BEFORE_RC=0
```
YENİ kanca (bu dal):
```
→ tsc --noEmit (proje geneli, yalnız staged dosyalar bloke eder)
✗ Commit durduruldu: tsc dosya-satır öneki OLMAYAN hata üretti (config/genel hata; hangi dosyaya ait olduğu belirsiz):
error TS5083: Cannot read file '/mnt/c/.../scratchpad/tsc-real/missing-base.json'.
E2E_AFTER_RC=1
```

Ek gözlem: `tsconfig.json(1,30): error TS6046: ...` biçimindeki hata (`.json` önekli) eski `\.tsx?\(` kalıbına uymadığı için ESKİ kanca tarafından sessizce geçiriliyordu; yeni kanca bunu da bloklar (dosya-satır öneki `.ts/.tsx` değil → tanınmayan satır).

### E. Sözdizimi
`sh -n githooks/pre-commit && sh -n scripts/hook-probe-pre-commit.sh` → `SYNTAX OK`.

## Platform beyanı

- **Windows (Git Bash, `git` Windows sürümü):** koşuldu — probe S1–S9 ham çıktı (B).
- **WSL Ubuntu 24.04 (Linux):** koşuldu — probe S1–S9 (C) ve gerçek-tsc uçtan uca (D).
- **mac:** KOŞULAMADI — bu ortamda mac yok. Kanca POSIX `sh` + `grep -E` + `[[:space:]]` kullanıyor; BSD grep'te de bu kalıplar standarttır, ama doğrulanmadı.

## Riskler

- **Davranış değişikliği (kasıtlı):** tsc'nin dosya-satır öneksiz HER çıktısı artık commit'i durduruyor — başka bir ajanın bozduğu `tsconfig` de dahil. Bu, kartın "HER hata satırı" hedefinin gereği; ama bir config hatası tüm ekibi bloklayabilir. Düzeltme yolu: hatayı düzelt (kanca bilerek kapıyı gevşetmiyor).
- Tanınmayan, dosya-satır öneksiz ama tsc'nin normal (hata olmayan) bir uyarı satırı basması durumunda kanca bloklar (fail-closed). Gözlemlenmedi; S7 (temiz) ve S9 (girintili) ile kapsandı.
- Gerçek tam `pnpm gate` (pre-push) bu worktree'de çalıştırılmadı (bkz. "Doğrulama kapsamı").

## Doğrulama kapsamı / açık noktalar

- Kartın DoD'undaki "Gate + CI yeşil, CRW ONAY" ve "normal commit/push, `gh pr checks` yeşil" adımları commit/push/PR sonrasında yapılacak; bu rapor güncellenecek.
- **PR #517 açıklaması (kart madde 4, N2/N3):** PR #517 zaten birleşmiş. Açıklamasındaki "ÖNCE" bloğu ve head bilgisi (`git 2.55.0.windows.5` / `git 2.43.0`) bu PR'da düzeltilmedi; yalnız not olarak yeni PR açıklamasında belirtilecek. PR #517 açıklamasını değiştirmedim.
- Yol notu: görev metnindeki `D:\agentdesk\docs\agent-results\...` ile kartın `docs/agent-results/<KOD>-<ajan>.md` (proje reposu) yolu çelişiyor. Bu rapor kartın ve görev metninin "proje reposu" tarafına göre `FONBRIDGE-dev` worktree'sinde yazıldı; diğer repoya yazılmadı.

## Değişen dosyalar

- `githooks/pre-commit` — `UNATTRIBUTED` kontrolü (+16), dosya modu 100755 korundu.
- `scripts/hook-probe-pre-commit.sh` — `othersmulti` + `mixed` sahte tsc modları, S8 ve S9 (+18).
- `docs/agent-results/NG-442-coe-gnd.md` — bu rapor.

## Sonraki adım

1. Commit (yalnız yukarıdaki üç yol; `git add -A` yok), normal `git commit` (`--no-verify` yok), `git push -u origin task/ng-442`.
2. Draft PR, base `dev`, açıklamada PR #517 N2/N3 notu ve Platform beyanı.
3. `gh pr checks` yeşil olana kadar izle; CRW ONAY kartta işaretlenecek.
