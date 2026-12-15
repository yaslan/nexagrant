# NG-568 — İzole test DB'sinde test kalıntısı: tespit, teardown, gate uyarısı

**Ajan:** qa-gnd (QA / Test Mühendisi)
**Kart:** TASK-MXLUV0M3Q72Z3 · **Sprint:** NG-S1-FAZ3-ORTAK · **Proje:** nexagrant
**PR:** #627 (taslak, base `dev`, birleştirilmedi) · **Dal:** `task/ng-568`
**PLATFORM BEYANI:** Windows 11 üzerinde, WSL Ubuntu-24.04 içinde koşuldu. mac ve Linux (yerel) koşulmadı.

## Ne yapıldı

1. **Tespit.** Kartın varsayımı (`cordis-*`, kayıt, davet e2e/live spec'leri kalıntı bırakır) ölçümle çürütüldü. Her spec öncesi/sonrası `Tenant`, `User`, `CordisParticipation`, `Invitation` sayıldı: bu aday spec'lerin hiçbiri satır bırakmadı (delta 0). Gerçek sızıntılar iki spec'te çıktı:
   - `tests/e2e/invoice-write-path.spec.ts`: `beforeAll`'ın oluşturduğu kullanıcı silinmiyordu (koşu başına +1 `User`).
   - `tests/province-lead-route.live.test.ts`: `route-c-<RUN>-<rastgele>` kiracıları `endsWith(-RUN)` ile yakalanmıyordu (koşu başına +1 `Tenant`).
2. **Teardown (yalnız kendi satırları).** İki spec'in teardown'ı artık yalnız bu koşunun oluşturduğu satırları siler; TRUNCATE yok. Invoice: oluşturulan kullanıcının id'si ile `deleteMany`. Province: `OR[endsWith(-RUN), startsWith(route-c-RUN-)]`.
3. **Gate uyarısı (kapı bloke etmez).** `scripts/gate-preflight.mjs` içine `checkResidue`: kiracı ya da kullanıcı sayısı tohumun (1 kiracı, 11 kullanıcı) 3 katını (`RESIDUE_FACTOR=3`) aşarsa ⚠ uyarısı verir ve `pnpm db:setup` ile yeniden kurmayı önerir. `scripts/gate-db-state.mjs` artık `tenants` ve `users` sayılarını da okur.
4. **Birim testleri.** `tests/gate-preflight.test.ts`: `checkResidue` için 5 test eklendi (tohum seviyesi sessiz geçer; kullanıcı/kiracı eşik aşımı uyarır; okunamayan durum "kontrol atlandı"; `runPreflight` hâlâ `ok=true`).

## Kanıt (ham çıktı)

**Kirli DB'de preflight** (teardown düzeltmesinden önce birikmiş veri):
```
⚠ test kalıntısı: kiracı 13 (tohum 1), kullanıcı 23 (tohum 11); 3 katı eşiğini aştı, önceki koşuların test verisi birikmiş. Düzelt: izole DB'yi yeniden kur (drop/create + pnpm db:setup).
EXIT=0
```

**Taze DB** (`drop/create` + `pnpm db:setup`, `db-setup: done`):
```
counts: 1|11|0 (kiracı|kullanıcı|CordisParticipation)
✔ test kalıntısı: tohum düzeyinde: kiracı 1 (tohum 1), kullanıcı 11 (tohum 11).
EXIT=0
```

**Birim testi:**
```
tests/gate-preflight.test.ts: 47 passed
```

**Sayım — tam `pnpm gate` koşuları** (`FONBRIDGE_GATE_NO_CACHE=1`, `E2E_PORT=5581`; sayılar: kiracı|kullanıcı|CordisParticipation|Invitation):

| Koşu | Kod düzeltmesi | Önce | Sonra | Sonuç |
|---|---|---|---|---|
| 1 (taze DB) | öncesi | 1\|11 (tohum) | 13\|22\|0\|0 | exit 0 — ilk oluşturma (sabit-slug fixture'ları) |
| 2 (önbelleksiz) | öncesi | 13\|22 | 14\|22\|0\|0 | exit 0 — `route-c-*` sızıntısı bulundu |
| 3 | sonrası | 14\|22\|0\|0 | 14\|22\|0\|0 | exit 0 · `852 passed, 26 skipped (34.3m)` |
| 4 | sonrası | 14\|22\|0\|0 | 14\|22\|0\|0 | **exit 1** — `[4/11] pnpm test`, aşağıya bakın |
| 5 | sonrası (son ağaç) | 14\|22\|0\|0 | 14\|22\|0\|0 | exit 0 · `11215 passed, 76 skipped` · `852 passed, 26 skipped (34.6m)` |

Koşu 5 çıktısının son satırları:
```
852 passed (34.6m)
GATE5_EXIT=0
```

**Pre-push kancası** (`git push -u origin task/ng-568`, `PUSH_EXIT=0`):
```
 * [new branch]        task/ng-568 -> task/ng-568
PUSH_EXIT=0
```

**Koşu 4 başarısızlığı (paylaşımlı yarış, kod hatası değil):** `tests/seed-demo-split.live.test.ts` (5/7 kırmızı). İlk hata: `tuple concurrently updated` (Postgres katalog eşzamanlılık hatası; `pnpm test` paralel dosyaları aynı anda çalıştırıyor). Aynı dosya koşu 3'te 7/7 geçti; izole koşuda `Test Files 1 passed, Tests 7 passed (7)`. Bu dosya değiştirdiğim hiçbir dosyaya bağlı değil; yarış, taşınan kiracı/rol katalog işlemlerinden kaynaklanıyor görünüyor.

## Değişen dosyalar

- `scripts/gate-db-state.mjs` — kiracı ve kullanıcı sayımı
- `scripts/gate-preflight.mjs` — `checkResidue`, `SEED_TENANTS`, `SEED_USERS`, `RESIDUE_FACTOR`
- `tests/gate-preflight.test.ts` — `checkResidue` testleri
- `tests/e2e/invoice-write-path.spec.ts` — `afterAll` kendi kullanıcısını siler
- `tests/province-lead-route.live.test.ts` — `route-c-<RUN>-*` teardown
- `docs/agent-results/NG-568-qa-gnd.md` — bu rapor

Commit'ler: `cfc9c6b3` (gate uyarısı), `8d50e770` (teardown). `.env` (izole DB bağlantısı, gitignore'da) commit'e girmedi.

## Riskler

- **`seed-demo-split` yarışı** koşu 4'te tam gate'i düşürdü. Bu iş bunu düzeltmedi; "yeşil gate" iddiası koşu 5 ve pre-push kancasına dayanıyor, koşu 4 başarısızlığı raporda açıkça duruyor.
- **Sabit-slug fixture'lar** (`ng527-e2e`, `fo81-e2e-tenant`, `m18-e2e-tenant` ... ~11 adet) ilk oluşumda satır ekliyor; `upsert` ile yeniden kullanılıyorlar, koşu başına büyümüyorlar. Ama tohum seviyesinin üstünde kalıyorlar, bu yüzden izole DB'de uyarı sürekli görünür. Gerçek bir sorun değil, ama "temiz" sayılmazlar.
- **Uyarı eşiği** (3×) kaba bir sezgi. Sabit-slug fixture'ları eklendikçe ya da seed değiştikçe `SEED_TENANTS`/`SEED_USERS` güncellenmeli.

## Açık sorular

- `seed-demo-split` yarışı için ayrı bir flake kartı açılsın mı? (Önerim: evet; bu iş kapsamında değil.)
- Kartta yazan sonuç yolu `D:\agentdesk\docs\agent-results\NG-568-qa-gnd.md`. Bu rapor repo içinde (`docs/agent-results/`) yazıldı; `D:\agentdesk` kopyası ayrıca istenirse oluşturulabilir.

## Sonraki adım

- PR #627 (taslak) incelemesi; birleştirme yalnız onayla yapılacak.
- Koşu 5 ile pre-push kancasının yeşil olduğu doğrulandı; kart `review` durumuna alınabilir.
