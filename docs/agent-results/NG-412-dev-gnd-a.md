# NG-412a — Birim testlerde duvar saati bütçesi yerine sayaç/neden assert'i

**Hüküm: TAMAM (commit 77d42b1b, push YOK).** Dört bomba testi artık süreye değil, koruma mekanizmasının sayacına ya da nedenine bağlı. Negatif kanıt: her korumayı kaldırınca ilgili test kırmızı. Yük altında (24 CPU çekirdeği meşgulken) 5 ardışık yeşil.

**Tip:** bug (flaky test) · **Kart:** TASK-MXDOCJ8S32AOJ (kısa kod NG-492) · **Dal:** task/ng-412a (origin/dev a38ee9a7'den)

**Platform:** Linux — WSL2 Ubuntu 24.04 (Node 26.5.0, pnpm 11.25.0). Windows ve mac'te koşulmadı. Windows tarafındaki `pnpm install` native modülde panikledi (çıkış 127, ayrıntı aşağıda); bu bir ortam sorunu, kod sorunu değil. Değiştirilen kod yolları platforma bağlı değil: `worker_threads`, `setImmediate`, zip/LZW sayaçları ve `performance` dosya yolu veya süreç yönetimi içermez; bu nedenle diğer platformda davranış değişmez (koddan çıkarım).

## Ne yapıldı

| Test | Eski assert (duvar saati) | Yeni assert (yükten bağımsız) |
|---|---|---|
| m18 event-loop (`tests/modules/m18-duplicate-review-event-loop.test.ts`) | `longestLoopStall < 250 ms` | Karşılaştırma sayısı = 1002·1001/2 = 501501; yield sayısı = ⌊501501 / 5000⌋ = 100 (>0) |
| m17 tablo bombası (`tests/m17-interreg-extract.test.ts`) | `Date.now() - t0 < slack(1500)` iki kez | Neden kodu: 49 MB → `too_large`; sınır içi → `malformed` |
| m17 para19 (aynı dosya) | `Date.now() - t0 < slack(1500)` | Yalnız `parse_too_heavy` kodu; süre üst sınırı yok |
| rag-pdf LZW bombası (`tests/rag-pdf-worker-isolation.test.ts`) | `ms < slack(5000)`, `worstGapMs < slack(500)` | `parse_too_heavy` + `maxStreamInflatedMb` detayı; decode'un worker thread'de koştuğu `threads.maxAlive >= 1` ile sayılıyor |

Uygulama değişikliği tek ve davranışsız: `src/modules/m18/server/duplicate-pairs.ts` içinde `findCandidatePairs` isteğe bağlı üçüncü parametre `stats?: { comparisons, yields }` alıyor ve sayıyor. Varsayılan çağrılarda hiçbir şey değişmiyor.

Korunan sınırlar kodda aynen duruyor: `COMPARISONS_PER_SLICE`, `maxNesting` ve `maxXmlBytes` kontrolleri, `maxParseMs` deadline'ı, `maxStreamInflatedMb` sayacı.

## Doğrulama (ham çıktı)

### Lint ve typecheck
```
pnpm lint  (WSL, tüm repo)          → LINT_EXIT=0   ("$ eslint" çıktısı, hata yok)
pnpm db:generate                    → GEN_EXIT=0    (Prisma client üretildi)
pnpm typecheck                      → TC_EXIT=0     (0 "error TS")
pnpm exec eslint <4 değişen dosya>  → ESLINT_EXIT=0
```
İlk typecheck denemesi Prisma client üretilmediği için 0'dan fazla hata verdi; `db:generate` sonrası temiz.

### Hedefli vitest (3 dosya)
```
 ✓ tests/rag-pdf-worker-isolation.test.ts (26 tests) 14534ms
     ✓ a 1.3 GB LZW bomb (~1 MB file) is refused at the real limits by the inflated-byte cap, in a worker thread 507ms
 Test Files  3 passed (3)
      Tests  63 passed (63)
VT_EXIT=0
```

### Negatif kanıt (her koruma kaldırıldı, ilgili test kırmızı, sonra geri alındı)
```
MUTANT m18 (COMPARISONS_PER_SLICE = 1e12)        exit=1
  × hands the loop back once per slice of comparisons on the 1.002-row e2e data
MUTANT m17-nesting (tables nesting cap kaldırıldı) exit=1
  × reads tables and paragraphs nested up to maxNesting ... (se-fb B3)
  × refuses the deeply nested table bomb by its cause, at either size (se-fb deeptbl)
MUTANT m17-deadline (maxParseMs = 1e9)            exit=1
  × ends the reading thread at its deadline and refuses with parse_too_heavy
MUTANT rag-cap (maxStreamInflatedBytes = MAX_SAFE) exit=1
  × one stream inflating past maxStreamInflatedMb
  × a 128 MB-inflating stream (~130 KB file) is refused at the real limits
  × LZWDecode
  × [/ASCIIHexDecode /FlateDecode] / [/ASCII85Decode /FlateDecode] / /RunLengthDecode
```
Geri alma sonrası mutasyon kalıntısı yok (grep ile doğrulandı: `COMPARISONS_PER_SLICE = 5_000`, `throw tooDeep('Tables')`, `const maxParseMs = limits.maxParseMs ?? …`, `maxStreamInflatedBytes: limits.maxStreamInflatedMb * MB` yerinde).

### Yük altında 5 ardışık koşum
24 adet `sh -c 'while :; do :; done'` (CPU çekirdeği sayısı kadar) arka planda koşarken, üç dosya 5 kez:
```
run 1 exit=0  Tests 63 passed (63)
run 2 exit=0  Tests 63 passed (63)
run 3 exit=0  Tests 63 passed (63)
run 4 exit=0  Tests 63 passed (63)
run 5 exit=0  Tests 63 passed (63)
LOAD_RESULT fail=0
```

### Commit
```
77d42b1b test(m17,m18,rag): pin bomb guards by count and cause, not wall clock (NG-412a)
Author: qa-gnd <qa-gnd@agentspace.invalid>
 src/modules/m18/server/duplicate-pairs.ts          | 12 ++++++
 tests/m17-interreg-extract.test.ts                 | 15 ++++---
 .../m18-duplicate-review-event-loop.test.ts        | 50 +++++++---------------
 tests/rag-pdf-worker-isolation.test.ts             | 12 ++++--
 4 files changed, 43 insertions(+), 46 deletions(-)
```
Commit yazarı, bu repo'nun yapılandırılmış git kimliğidir (`qa-gnd`); değiştirilmedi. Commit'te yalnız bu dört dosya var; `git add -A` kullanılmadı.

## Riskler ve notlar

- **Pre-commit hook devre dışı kaldı.** `githooks/pre-commit` çalıştırılabilir değil; git "hook was ignored" uyarısı verdi. Bu commit'te hook çalışmadı. Lint yukarıdaki gibi dört dosya üzerinde ayrıca koşuldu (çıkış 0). Hook'u düzeltmek repo modunu değiştirmek olur; bu kartın kapsamı dışında bırakıldı.
- **Windows `pnpm install` çöktü.** Windows tarafında `pnpm install --frozen-lockfile` native bir modülde "non-unwinding panic" ile çıkış 127 verdi; `node_modules` boş kaldı. Bu yüzden her şey WSL içinde koşuldu. Windows'ta `pnpm lint`/`typecheck` koşulamadı (koşulamadı + neden).
- **Worktree gürültüsü.** Windows checkout'u nedeniyle `git status` çok sayıda dosya modu (`M`/`T`) farkı gösteriyor (`core.fileMode`). Bunlar içerik değişikliği değil; commit yalnız dört dosyayla sınırlandı.
- **Worktree `.git` dosyası** Windows UNC yolu içeriyor. WSL'den `GIT_DIR=/home/aslan/alan/FONBRIDGE/.git/worktrees/FONBRIDGE-ng412a` ile okunabiliyor; commit bu yolla yapıldı (hook'lar dahil).
- **Kalan wall-clock assert'leri (bilerek bırakıldı):** `m17` flat hostile olayı (`maxGap < slack(120)`) ve diğer `slack(...)` kullanan testler bu kartın dört testi değil; kapsam dışı. Benzer flakiness görülürse ayrı kart.
- **Brief ile sapma:** Brief worktree'yi `~/alan/FONBRIDGE-ng412a` ve sonuç dosyasını `D:\agentdesk\...` olarak tarif ediyordu. Çalışma alanı WSL'deki `/home/aslan/alan/FONBRIDGE-ng412a` oldu; bu rapor da repo içinde `docs/agent-results/` altında. Push yapılmadı (liderde).

## Açık sorular

1. `githooks/pre-commit` dosyasına çalıştırma izni verilsin mi? (Repo modu değişikliği; onay gerektirir.)
2. Bu dal origin'e push edilsin mi, yoksa lider mi push edecek? (Brief: push yok.)

## Sonraki adım

Lider dalı gözden geçirip push ederse PR açılır. Kart TASK-MXDOCJ8S32AOJ `review` durumuna alınabilir.
