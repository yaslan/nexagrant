# NG-477 — Gate: push ön koşul kontrolü + adım süre kaydı; e2e workers:2 ölçümü

hüküm: KISMİ — A (push ön koşul kontrolü) ve B (adım adım süre kaydı) uygulandı ve test edildi; C (e2e `--workers=2` izole ölçümü) koşulmadı (gerekçe aşağıda).
tip: feature
platform: Linux (WSL Ubuntu-24.04, node v26.5.0, pnpm 11.25.0) koşuldu. Windows: `pnpm install` UNC yolunda panikledi; gate testleri Windows'ta koşulmadı. macOS: koşulmadı.

Dal: `task/ng-477` (taban `origin/dev` 166b5735). Push edilmedi.
Not (yol çakışması): görev metni `D:\agentdesk/docs/agent-results/NG-477-dev-gnd.md` diyordu; bu rapor depo kuralı gereği `docs/agent-results/NG-477-dev-gnd.md` (worktree kökü) altına yazıldı.

## Ne yapıldı

### A — push ön koşul kontrolü (`scripts/gate-preflight.mjs`, `scripts/gate-lock.mjs`)
- Üç kontrol, kilit alınmadan ve kuyruğa girilmeden önce yapılır:
  1. `git rev-parse --git-dir` çalışır ve dönen gitdir diskte var (kırık worktree yakalanır).
  2. `DATABASE_URL` ortamdan ya da `.env`'den okunur, postgres şemasıdır ve veritabanı adı içerir. Yalnız `host:port/db` yazdırılır; parola ve kullanıcı yazdırılmaz.
  3. `git ls-remote --heads origin` 10 sn içinde yanıt verir (`REMOTE_TIMEOUT_MS=10000`). Zaman aşımında "yanıt vermedi ... Gate başlatılmadı" mesajı çıkar.
- Herhangi biri tutmazsa `✖ Ön koşul tutmadı; gate kilidi alınmadı, kapı koşmadı.` yazılır ve çıkış kodu 1'dir.
- Önbellek kısa yolu (`gate-cache`) bu kontrolden sonra değil, önce davranır; kontrol yalnız tam gate'te (`isGate && !nested`) çalışır.
- Test koşucuları için kapatma anahtarı: `FONBRIDGE_GATE_PREFLIGHT=0`. Yalnız sahte kök kullanan testlerde (`gate-lock`, `require-db-object`, `gate-cache`) ayarlanır; gerçek push'ta ayarlanmaz.

### B — adım adım süre kaydı (`scripts/gate-timed.mjs`, `package.json`)
- `package.json`: `gate:core` artık `node scripts/gate-timed.mjs`; eski zincir aynen `gate:steps` anahtarına taşındı (11 adım, sırası ve içeriği değişmedi).
- Sarmalayıcı adımları sırayla koşar; ilk başarısız adımda durur ve kırılan adımın çıkış kodunu koşunun çıkış kodu yapar. Sinyalle ölen adım kırmızı sayılır (kod yoksa 1).
- Her adım için `<LOCK_DIR>.history.jsonl` dosyasına `{at, kind:"step", command, step, name, ms, code, ok, failedStep?}` satırı yazılır. Yazma hataları gate'i etkilemez.
- Geriye uyum: tam koşu satırları (kind yok) aynen yazılır. `gate-lock.mjs` `estimateMs` artık `kind:"step"` satırlarını saymaz ve son 40 satırdan son 20 tam koşuyu alır.

### C — e2e `--workers=2` ölçümü: koşulmadı
- Seçilen yol: **kuyruk yolu** (`node scripts/gate-lock.mjs pnpm test:e2e --workers=2`). Gerekçe: paylaşımlı mailpit (1025/8025) ve CPU'ya dokunmamak için tek güvenli yol bu.
- Koşulmamasının nedeni: WSL kilidi `pid 1456333` (FONBRIDGE-ng473) tarafından 17:34'ten beri tutuluyor; kuyrukta 9 bekleyen gate var. Bu kuyrukla ölçüm bu oturumda bitmez.
- Diğer yol (ayrı mailpit portu) `playwright.config.ts` değişikliği gerektirir; brief bunu yasaklıyor.
- Ön koşullar henüz kurulmadı: `.env` (izole DB adı, 127.0.0.1 port), docker PG (pgvector:pg16), `pnpm db:setup`, mailpit.
- Sonuç: süre, kırmızı sayısı ve 2 koşuluk flake kontrolü YOK. Bu değerler verilmiyor.

## Kanıt (ham çıktı)

Test çalıştırmaları (WSL, `npx vitest run`):

```
tests/gate-lock.test.ts tests/gate-cache.test.ts tests/gate-cache-exit-code.test.ts
tests/gate-exit-code.test.ts tests/require-db-object.test.ts tests/gate-isolated-e2e-port.test.ts
tests/gate-preflight.test.ts tests/gate-timed.test.ts
 Test Files  8 passed (8)
      Tests  78 passed (78)
VITEST_EXIT 0
```

`tests/gate-timed.test.ts` tek başına: `Tests 7 passed (7)`.

Kök neden ve düzeltme (gate-cache): önceki bir düzenlemem `tests/gate-cache.test.ts` içinde `FONBRIDGE_GATE_LOCK_DIR: lockDir` satırını silmişti. Sonuç: sahte-kök testler gerçek WSL kilidini (`~/.cache/fonbridge-gate.lock`) bekledi ve asılı kaldı (300 sn zaman aşımı, VITEST_EXIT 124). Satır geri konuldu; `FONBRIDGE_GATE_PREFLIGHT: '0'` ayrı bir satır olarak eklendi. Diff artık yalnız +1 satır. Orijinal dosyayla karşılaştırmalı koşu da geçti (27/27).

Tip ve lint:

```
pnpm db:generate         → GEN_EXIT 0   (Prisma istemcisi üretildi; ilk typecheck bunu gerektiriyordu)
pnpm typecheck           → TYPECHECK_EXIT 0   (ilk koşuda 6 hata vardı, hepsi gate-timed.test.ts; mjs'e JSDoc tipi eklenerek giderildi)
eslint (değişen dosyalar) → LINT_EXIT 0
```

Kuyruk kontrolü: `~/.cache/fonbridge-gate.lock.queue/` içinde `ng477` geçen kayıt yok. Bu oturumdan kalan süreç yok.

## Değişen dosyalar

- `scripts/gate-preflight.mjs` (yeni) — A kontrolleri
- `scripts/gate-timed.mjs` (yeni) — B sarmalayıcı
- `scripts/gate-lock.mjs` — ön koşul çağrısı ve ETA'nın `kind:"step"` filtresi
- `package.json` — `gate:core` → sarmalayıcı, `gate:steps` (eski zincir)
- `tests/gate-preflight.test.ts` (yeni, 15 test + gate-lock entegrasyonu)
- `tests/gate-timed.test.ts` (yeni, 7 test)
- `tests/gate-lock.test.ts`, `tests/require-db-object.test.ts` — kopya listesine `gate-preflight.mjs`, `FONBRIDGE_GATE_PREFLIGHT=0`
- `tests/gate-cache.test.ts` — `FONBRIDGE_GATE_PREFLIGHT=0` (+1 satır)

Commit kapsamı dışında bırakılan: worktree'deki mod/tip-değişikliği (`T`) ve `0`-satırlık diff'ler (`.claude/skills/*`, `docs/artifacts/*`, `deploy/*` vb.). Bunlar WSL/Windows dosya modu farkıdır, bu görevle ilgisi yok.

## Riskler

- A'nın ön koşulu `git ls-remote` ile ağa çıkar; kötü ağda her gate'e en fazla 10 sn ekler (zaman aşımında durur).
- `FONBRIDGE_GATE_PREFLIGHT=0` kaçış yolu kötüye kullanılabilir. Yalnız test koşucuları için belgelendi; gerçek push'ta ayarlanmamalı.
- B'nin süre ölçümü adım çıktısını da kapsar; adımlar `stdio: inherit` ile koştuğu için çıktı kaydı tutulmaz.
- Windows'ta gate testleri koşulmadı; pnpm UNC worktree'de paniklediği için Windows'a özgü davranış doğrulanmadı.

## Açık sorular

- C ölçümü için kuyruk yolunu şimdi kuyruğa mı koyalım (sonra koşar), yoksa kuyruk boşaldıktan sonra mı? Kuyruk şu an saatler sürüyor; bu karar sende.
- Görev metnindeki `D:\agentdesk/...` yolu mu, yoksa depo içi `docs/agent-results/` yolu mu kabul edilsin?

## Sonraki adım

1. Push'tan önce C: kuyruk boşalınca `.env` (izole DB) + docker PG + `pnpm db:setup` + mailpit hazırla, sonra `node scripts/gate-lock.mjs pnpm test:e2e --workers=2` iki kez koş; süre, kırmızı sayısı ve flake sonucunu bu dosyaya ekle.
2. Kabul sonrası `task/ng-477` push'u (bu görevde push yok).
