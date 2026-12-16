# NG-416 — QA raporu (qa-gnd)

**Hüküm:** Kök neden test harness'te; ürün koruması (withdrawal) doğru çalışıyor. Test düzeltildi ve yerelde yeşil (decision-log 30/30). **Ama `pnpm gate` KIRMIZI (`GATE_RC=1`):** 9 dosyada 23 test başarısız; hiçbiri decision-log değil, hepsi çalışma alanı çevresinden kaynaklanıyor görünüyor (aşağıda). Gate yeşil olmadan push (pre-push kancası tam gate koşar) ve taslak PR yapılamaz. **Yayına uygun DEĞİL — engel: gate çevresi.**
**Tip:** bug (kararsız test: `declaration and withdrawal racing` > `the action maps it: WITHDRAW_CONFLICT`)
**Platform:** Linux (Ubuntu 24.04 / WSL2 üzerinde), Postgres 16 + pgvector konteyneri (`ng416-pg`, izole DB `fabrika_test_ng416`, 127.0.0.1:5616).

## Ne yapıldı
- `tests/decision-log.live.test.ts` içindeki `rowChangedMidWrite` yardımcısının bekleme tespiti düzeltildi.
- Eski tespit, veritabanı genelinde "Opportunity üzerinde bekleyen herhangi bir UPDATE" arıyordu. Bu, **başka bir opportunity'de** bekleyen bir oturum yüzünden de tetiklenir. Holder (kilidi tutan işlem) henüz bırakmadan `change` commit edilirse, `write` (withdraw) `findFirst` ile `SUBMITTED` okuyup `success: true` döndürür.
- Yeni tespit yalnızca **kendi holder'ımızın pid'ine** bağlı bekleyicileri sayar: `${holderPid} = ANY(pg_blocking_pids(pid))`.
- Regresyon testi eklendi: `a waiter on another opportunity does not end the wait early: still CONFLICT` (server action yolu, `WITHDRAW_CONFLICT` bekler).
- `rowChangedMidWrite` içinden kullanılmayan `opportunityId` parametresi kaldırıldı; çağrı noktaları güncellendi.
- Ürün kodu (`src/lib/k5-pipeline/withdrawal.ts`, `actions.ts`) **değiştirilmedi**: koşullu `updateMany` + reread doğru `CONFLICT` üretiyor (mutant 2 ile doğrulandı, aşağıda).

## Kanıt

### 1. Tekrar üretim (düzeltme öncesi, eski tespit)
| Koşu | Sonuç |
|---|---|
| decision-log tek başına ×50 | 50/50 yeşil |
| tam live set ×6 + ×8 | decision-log hiç kırmızı değil |
| **eski tespit + yabancı bekleyici** (`ng416-loop solo 15`) | **14/15 kırmızı, hepsi `WITHDRAW_CONFLICT`**: `expected { success: true } to deeply equal { success: false, error: 'WITHDRAW_CONFLICT' }` |
| **düzeltilmiş tespit + yabancı bekleyici** (aynı mod, 15) | **15/15 yeşil** (`TOTAL mode=solo runs=15 non_green=0`) |

Teşhis logu (eski tespit, kırmızı koşu): `[NG416DIAG] poll-hit n=1 blockedByHolder=0 holder=46561` — tespit, holder'a bağlı olmayan bir bekleyiciyle tetiklenmiş.

### 2. Mutant doğrulaması
| Mutant | Sonuç |
|---|---|
| M1: tespit DB geneline döner (`OR true`), yalnız yeni regresyon testi, `-t` ile ×10 | 1/10 kırmızı (zamanlamaya duyarlı; düşük duyarlılık, aşağıda not) |
| M1: aynı mutant, tam dosya ×5 (yabancı bekleyici yok) | 0/5 kırmızı — beklenen: yarışı tetikleyen bekleyici yok |
| M2: `withdrawal.ts` içinde `status: opp.status` koşulu düşürülür | **kırmızı**: `WITHDRAW_CONFLICT` testi `success: true`; `a withdrawal while "submitted" commits` testi `{ decision: … }` döndürür (beklenen `{ refused: 'CONFLICT' }`) |
| Düzeltilmiş test, tek başına ×10 | 0/10 kırmızı |
| Düzeltilmiş test, tam dosya ×5 | 0/5 kırmızı (30/30 her koşu) |

Mutant dosyaları koşudan sonra geri yüklendi ve `cmp` ile doğrulandı.

### 3. Lint / typecheck / dosya koşusu
- `pnpm lint` → rc=0
- `pnpm typecheck` → rc=0
- `pnpm exec vitest run tests/decision-log.live.test.ts` ×3 → `Tests 30 passed (30)` ×3

### 4. Ayrı bulgu: bağlantı tükenmesi (WITHDRAW_CONFLICT değil)
Stres koşusunda (3 tam suite + solo ×60 eşzamanlı, aynı DB) dört decision-log hatası çıktı; hepsi şu hata:
`Too many database connections opened: remaining connection slots are reserved for roles with the SUPERUSER attribute` (Postgres 53300).
Etkilenen: `reactivation (NG-241) > of two concurrent reactivations…`, `another tenant cannot reactivate`, ve iki dosya düzeyi hata. Bu bir **altyapı/bağlantı havuzu** sorunu; withdraw ürün koşulunu ilgilendirmiyor. Kapsam dışı bırakıldı; ayrı kayıt olarak not edildi.

## Değişen dosyalar
- `tests/decision-log.live.test.ts` (yalnız bu dosyanın içeriği; `git diff --ignore-cr-at-eol --stat` → 58 satır)
- `docs/agent-results/NG-416-qa-gnd.md` (bu rapor)

Not: worktree'de Windows autocrlf nedeniyle ~80 dosya "değişmiş" görünüyor (içerik farkı yok, `--ignore-cr-at-eol` ile doğrulandı). Commit yalnızca yukarıdaki dosyalar ile yapılacak.

## Riskler
- **Regresyon testi düşük duyarlılıkta:** tek başına ×10 koşuda eski tespite karşı 1/10 kırmızı. Eski tespitin 15 koşuda 14 kırmızı verdiği senaryo (tam dosya koşusu) doğrudan yeniden üretildi; ancak regresyon testi yarışın tam zamanlamasına bağlı. Gerçek kırmızı senaryo için tam dosya koşusu daha güvenilir.
- **Stres altında bağlantı tükenmesi**: `SUPERUSER` slotları tükenirse decision-log dosya düzeyinde düşebilir. Ayrı iş olarak takip edilmeli.
- Takım ortamındaki 2/4 kırmızının bu kökten geldiği **doğrulanmadı**. Yerelde aynı mekanizma (eski tespit + başka bekleyici → `success: true`) yeniden üretildi; takım ortamında bu koşulun oluştuğu log ile gösterilmedi.

## Açık sorular
- Bağlantı tükenmesi (SUPERUSER slot) için hangi havuz/limit ayarı hedeflenecek? (kapsam dışı)

## Gate sonucu (izole DB `fabrika_test_ng416`, E2E_PORT=3113)
`pnpm gate` → **GATE_RC=1**, `Test Files 9 failed | 663 passed | 4 skipped`, `Tests 23 failed | 9460 passed | 130 skipped`. Log: `/home/aslan/alan/wt/ng416-runs/gate.log`.

Başarısız dosyalar (decision-log YOK):
| Dosya | Test sayısı | Görünen sebep |
|---|---|---|
| tests/live-suite-shared-db-guard.test.ts | 7 | mutant beklentileri (CRLF içerik) |
| tests/server-action-rbac-guard.test.ts | 5 | içerik `\r\n` ile karşılaştırılıyor |
| tests/pnpm-overrides-same-major.test.ts | 4 | `pnpm-workspace.yaml` satır sonu (116 CR) |
| tests/live-skip-gate.test.ts | 2 | `.github/workflows/ci.yml` (516 CR) |
| tests/rls-coverage.test.ts | 2 | ci.yml `\r\n` içeriği; `expert_prereg_verify` scope guard |
| src/modules/m8/server/schema-contract.test.ts | 1 | `git ls-files` boş (aşağıda) |
| tests/app-url-self-links.test.ts, tests/expert-prereg-kvkk-notice.test.ts, tests/pre-push-hook.test.ts | 1'er | (ayrıntı log'da; dosyalar decision-log'a bağlı değil) |

Ham kanıt:
- `.github/workflows/ci.yml` worktree'de 516, `pnpm-workspace.yaml` 116, `withdrawal.ts` 298 CR karakteri içeriyor (Windows autocrlf checkout).
- `git -c safe.directory='*' ls-files` → `fatal: not a git repository: //wsl.localhost/.../FONBRIDGE/.git/worktrees/ng-416` (WSL'den worktree gitdir'i okunamıyor), `schema-contract` testi "git ls-files answered nothing" diyor.
- Dokuz dosyanın hiçbiri `decision-log` metnine bağlı değil (grep: 0).

**Doğrulanmadı:** bu 23 kırmızının ana dal (`origin/dev`) üzerinde de kırmızı olduğu ayrıca koşulmadı. Kanıt dolaylı: değişikliğim tek bir test dosyasında, bu dokuz dosya onu içe aktarmıyor ve hata sebepleri CRLF/git-index. Temiz (LF, okunabilir gitdir) bir checkout'ta gate koşusu bunu kesinleştirir.

## Sonraki adım
1. Temiz bir Linux checkout'ta (CRLF'siz, okunabilir `.git`) `pnpm gate` koşulmalı; bu rapordaki 9 dosyanın baseline'da da kırmızı olup olmadığı orada görülür.
2. Gate yeşil olunca: commit (yalnız `tests/decision-log.live.test.ts` ve bu rapor), `git push -u origin task/ng-416` (`--no-verify` YOK), `git ls-remote --heads origin task/ng-416`, taslak PR base `dev`, merge YOK, `gh pr checks` ham çıktısı.
