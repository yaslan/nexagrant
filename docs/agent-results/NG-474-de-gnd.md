# NG-474 — Konsept notu bölümlerini paralel üret (de-gnd)

**Hüküm: M3 BEKLENİYOR** — kod ve yerel doğrulama bitti; push, `task/ng-466-m3` uzakta görünene kadar bekliyor. Tam `pnpm gate` bu oturumda koşulamadı (makine çapı gate kilidi başka bir oturumda; aşağıya bak). PR açılmadı (lider açar).

## Platform beyanı

- Doğrulama: Windows 11 Pro ana makine üzerinde, işler WSL2 Ubuntu 24.04 (Linux) içinde koştu. Node/pnpm/vitest/Postgres (Docker, pgvector:pg16) Linux'ta.
- Dokunulan kod yolu platforma bağlı değil: süreç öldürme, dosya yolu, kabuk ikilisi, ekran/izin yok. macOS'ta aynı kod ve aynı testler çalışır; mac'te koşulmadı.

## Ne yapıldı

1. **Paralel üretim, sınırlı eşzamanlılık.** `src/modules/m2/server/actions.ts` içindeki sıralı `for (const section of schema)` döngüsü, `mapWithConcurrency` ile en fazla 3 eşzamanlı çağrıya çevrildi. Sabit tek yerde: `CONCEPT_SECTION_CONCURRENCY = 3` (`src/modules/m2/server/bounded-concurrency.ts`). `src/lib/env.ts`'e yeni değişken eklenmedi.
2. **Sıra korunur.** Sonuçlar tamamlanma sırasına göre değil şablon sırasına göre birleştirilir; kaydedilen `content` anahtarları şablonla aynı sırada.
3. **Hata sözleşmesi (NG-466 m3 kısmi bölüm).** Bir bölüm hata verirse hata kendi içinde yakalanıp değer olarak döner; diğer bölümler durdurulmaz ve kaydedilir. Başarısız bölüm boş kalır ve `missingSections` ile adıyla bildirilir; `partialReason` şablon sırasındaki ilk hatanın kodu. Hiç bölüm üretilemezse boş taslak kaydedilmez (`EMPTY_DRAFT` ya da ilk hata kodu).
4. **Kredi/AiUsageLog.** Her bölüm kendi `generateText` → `generateCompletion` çağrısıdır: kendi kredi rezervasyonu (tenant kilidi altında), kendi `AiUsageLog` satırı, kendi `CreditLedger` düşümü. `src/lib/llm.ts` değiştirilmedi; prompt metni değişmedi (`tests/prompt-snapshots.test.ts` yeşil, snapshot dosyası git'te değişmedi).
5. **Eski testler yeni sözleşmeye çevrildi.** Eski testler "ilk hatada dur / sonrası çağrılmaz" ve "tek bölüm hatası → kod, not yok" davranışını sabitliyordu; bunlar bilerek değiştirildi (aşağıdaki "Davranış değişikliği" bölümüne bak).

## Davranış değişikliği (lidere not)

- **Önceden:** bir bölüm hata verince sonraki bölümler hiç çağrılmıyordu (kredi harcanmıyordu).
- **Şimdi:** her bölüm denenir. Başarılı olan her bölüm kredi harcar; hata veren bölüm (ör. yetersiz kredi) reddedildiği için harcamaz.
- Sonuç: yetersiz kredide, eskiden hiç çağrılmayan sonraki bölümler artık kredi harcayıp kaydedilebilir. Canlı test bunu kanıtlıyor (aşağıda). Kart "bir bölüm hata → diğerleri kaydedilir" istediği için bu bilinçli.

## Değişen dosyalar

- `src/modules/m2/server/actions.ts` — döngü → `draftOneSection` + `mapWithConcurrency`
- `src/modules/m2/server/bounded-concurrency.ts` — YENİ (sabit + `mapWithConcurrency`)
- `src/modules/m2/server/bounded-concurrency.test.ts` — YENİ (birim: sınır ≤3, sıra, boş liste, geçersiz limit)
- `src/modules/m2/server/actions.test.ts` — `it.each` 5 hata senaryosu: her bölüm aynı hatayı alacak şekilde (3 kez `mockRejectedValueOnce`)
- `tests/concept-note-partial-draft.test.ts` — "ilk hatada dur" testleri yeni sözleşmeye çevrildi
- `tests/concept-note-parallel.test.ts` — YENİ (7 bölüm: ≤3 eşzamanlılık ve tepe=3, sıra, kısmi başarı, hepsi başarısız, süre ölçümü)
- `tests/concept-note-parallel.live.test.ts` — YENİ (canlı DB: AiUsageLog sayısı, kredi toplamı, bakiye)
- `docs/agent-results/NG-474-de-gnd.md` — bu rapor

## Kanıt (ham çıktı)

### Hedefli birim testleri (m2 + prompt snapshot)
```
Test Files  9 passed (9)
     Tests  150 passed (150)
```

### Tüm birim paketi — `pnpm test`
```
Test Files  723 passed | 4 skipped (727)
     Tests  10270 passed | 76 skipped (10346)
UNIT_EXIT=0
```
(Canlı testler de bu koşuda izole DB'ye karşı çalıştı.)

### Lint ve typecheck
```
LINT_EXIT=0
TC_EXIT=0
```

### Canlı DB — yeni test + mevcut kredi rezervasyon testi
```
✓ tests/concept-note-parallel.live.test.ts (2 tests)
   ✓ fully funded: 4 sections, 4 usage rows, 4 debits, balance 0, at most 3 in flight
   ✓ underfunded: 2 of 4 sections drafted and saved, 2 named missing, refused calls write no usage row
✓ tests/llm-credit-reservation.live.test.ts (7 tests)
Test Files  2 passed (2)   Tests  9 passed (9)
```
Canlı testin doğruladıkları:
- Tam finanse (4 kredi / 4 bölüm): `AiUsageLog` satırı = 4, kredi toplamı = 4, `usage:M2` düşümü = 4 satır, toplam −4, bakiye tam 0 (çift düşüm yok). Sağlayıcıya tepe eşzamanlılık = 3. Not sırası şablonla aynı.
- Yetersiz (2 kredi / 4 bölüm): 2 bölüm kaydedildi, 2 `missingSections`, `partialReason = INSUFFICIENT_CREDITS`, sağlayıcıya giden istek = 2 (reddedilenler sağlayıcıya gitmedi), `AiUsageLog` = 2, bakiye 0.

### Süre ölçümü (sahte LLM gecikmesi 150 ms/çağrı, 7 bölüm)
```
sabit=1 (eski sıralı davranış): parallel wall 1056 ms (serial bound 1050 ms)  → test başarısız (beklenen: sıralı, sınırın üstünde)
sabit=3 (yeni):                 [NG-474] 7 sections x 150 ms fake delay: parallel wall 451 ms
```
Önce 1056 ms, sonra 451 ms (≈%57 kısalma). Sabit sonradan 3'e geri alındı ve doğrulandı.

### Diğer gate kontrolleri (DB'li olanlar dahil)
```
i18n:check EXIT=0
rls:check EXIT=0
rls:bypass-check EXIT=0
rls:verify --require-db EXIT=0  (75 kiracıya özel tabloda politika GERÇEKTEN ölçüldü)
alerts:check EXIT=0  (öksüz alarm yok)
```

## Koşulamayan / yapılmayan

- **Tam `pnpm gate` koşulmadı.** Makine çapı gate kilidi (`~/.cache/fonbridge-gate.lock`) `task/ng-469` için çalışan başka bir gate'te (pid 2542956, ~4 saat). Kilidi öldürmedim ve atlamadım (e2e portları ve paylaşımlı mailpit bu kilide bağlı). Gate'in lock'suz kontrolleri yukarıda koşuldu.
- **e2e (Playwright) koşulmadı** — aynı gerekçeyle (paylaşımlı mailpit / kilit).
- **Push yapılmadı.** `git ls-remote origin refs/heads/task/ng-466-m3` boş dönüyor: m3 henüz uzakta değil. Kart kuralı: push ancak m3 uzakta göründükten sonra.
- **PR açılmadı** (kart: lider açar). PR base `dev` olmalı.

## Riskler

- Tam gate ve e2e koşulmadığı için PR CI'ı şu an için kanıtsız; gate kilidi serbest kalınca tam `pnpm gate` gerekir.
- Yerel taban `task/ng-466-m3` (328bf066) m3 uzakta görününce değişirse rebase gerekebilir; rebase sonrası `pnpm db:setup` (kart ve memory notu).
- Davranış değişikliği (yukarıda): yetersiz krediyle sonraki bölümler artık denenip kredi harcayabilir.

## Açık sorular

- Yok (kart netti). Teknik seçimler: eşzamanlılık sabiti kod sabiti (env değişkeni değil); "ilk hata" = şablon sırasındaki ilk başarısız bölüm.

## Sonraki adım

1. Tam `pnpm gate`'i makine kilidi serbest olunca koş (izole DB: `fabrika_test_ng474`, port 5524; container `ng474-pg`, iş bitince `docker rm -f ng474-pg`).
2. `task/ng-466-m3` uzakta görününce `E2E_PORT=<boş port> git push -u origin task/ng-474` (pre-push gate tam koşar).
3. PR'ı lider açar (base `dev`).
