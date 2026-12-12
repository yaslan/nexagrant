# NG-534 — llm-call-cut uyarısı saatlik dedupe + kesilen çağrıda hold testi (coe-gnd)

**Hüküm:** PR #602 incelemesinin (REVIEW-NG534-crw-gnd.md, hüküm DÜZELTME) düzeltmeleri uygulandı: Ö-1 (blokeci), Ö-2, Ö-3, Ö-4, Ö-5. Kapsam, lider kararı K-591935 = A ile `src/lib/observability/system-alert.ts` dahil edildi.

**Platform beyanı:** Sunucu tarafı iş. Doğrulama Windows 11 Pro ana makinede, WSL Ubuntu-24.04 içinde yapıldı (Linux, Node v24, pnpm, Postgres pgvector pg16 Docker konteyneri `ng534-pg`, port 55534, DB `fabrika_test_ng534`). Windows-yerel koşu yapılmadı.

## Ne değişti

1. **Ö-1 — dedupe anahtarı veritabanında filtrelenir** (`src/lib/observability/system-alert.ts`, `findOpenDuplicate`). Anahtarlı satırda aday sorgusu `meta: { path: ['alertDedupeKey'], equals: <anahtar> }` ile filtreliyor; `take: 5` artık yalnız kimlik karşılaştırması için. Anahtarsız uyarılar eskisi gibi `message` ile daraltılıyor. Kök neden: `llm-call-cut` tüm modül/amaç çiftleri için aynı `source`'u kullanıyor; en yeni 5 aday başka anahtarlardan oluşursa çiftin kendi satırı hiç okunmuyordu.
2. **Ö-2 — provider anahtarda değil, belgede** (`src/lib/llm.ts` `alertCutCall` yorumu, `docs/BILLING.md` "Kesilen çağrı"). Seçim gerekçesi: anahtar `llm-call-cut:<module>:<purpose>:<UTC saat>` biçimi kart tanımıyla birebir aynı kalsın; satır ilk çağrının `meta.provider` / `meta.model` değerini taşır ve bu BILLING'de açıkça yazılı.
3. **Ö-3 — canlı test kapsamı daraltıldı.** `tests/llm-call-cut-dedupe.live.test.ts` `recordAlert`'i `cutAlertDedupeKey` anahtarıyla çağırıyor. `generateCompletion` → `alertCutCall` yolunun canlı DB'de koşturulması bu işte kurulmadı (tenant, kredi ve sağlayıcı çifte-testi gerektiriyor). Cut→anahtar bağlantısı birim testte ölçülüyor (`src/lib/llm.total-limit.test.ts`). İddia BILLING notunda bu şekilde daraltıldı.
4. **Ö-4 — saat testi.** `src/lib/llm.total-limit.test.ts`: yalnız `Date` sahte, saat `2026-12-11T14:30Z`'ye sabitlendi; `dedupeKey` tek değerle (`…:2026-12-11T14`) karşılaştırılıyor. Etkisiz `not.toContain('tenant_1')` kaldırıldı.
5. **S3 canlı senaryosu** (`tests/llm-call-cut-dedupe.live.test.ts`): A, sonra aynı source'ta 5 başka çift, sonra A tekrar → A için tek satır, `deduped: true`, `repeatCount: 2`.
6. **Ö-5** — bu dosya güncellendi.
7. **BILLING notu**: "açık satırlar saatte bir birikir, çift başına günde ≈24 satır" ve Ö-2/Ö-3 sınırları eklendi.

## Kanıt

**S3 kırmızı (düzeltme öncesi):** `system-alert.ts` `c1a557b7` sürümüyle geçici olarak geri alındığında:
```
× S3: A, five other pairs in the same source, then A again still leaves one row for A
AssertionError: expected { status: 'recorded', …(1) } to match object { deduped: true, repeatCount: 2 }
Tests 1 failed | 1 passed (2)
```
**S3 yeşil (düzeltme ile):** `Tests 2 passed (2)`.

**Mutasyon (yalnız yeni filtre kaldırıldı, `-t S3`):**
```
MUTANT_FILTER_COUNT=0
AssertionError: expected { status: 'recorded', …(1) } to match object { deduped: true, repeatCount: 2 }
Tests 1 failed | 1 skipped (2)
RESTORE_OK   (sha256 birebir eşleşti)
```

**Lint / typecheck / odaklı testler:**
```
pnpm lint        → çıkış 0
pnpm typecheck   → çıkış 0
vitest src/lib/llm src/lib/observability tests/llm-call-cut-dedupe.live.test.ts
Test Files  12 passed (12)   Tests  179 passed (179)
```

**Tam gate:** `git push` öncesi pre-push kancası tam `pnpm gate` koşar; sonuç push raporunda (`NG-534-coe-gnd-2.md`).

## Değişen dosyalar

- `src/lib/observability/system-alert.ts`: Ö-1 filtresi, `DEDUPE_CANDIDATE_LIMIT` yorumu
- `src/lib/llm.ts`: `alertCutCall` yorumu (Ö-2)
- `src/lib/llm.total-limit.test.ts`: sabit saat, tek değer (Ö-4)
- `tests/llm-call-cut-dedupe.live.test.ts`: S3 senaryosu, çok modüllü temizlik
- `docs/BILLING.md`: "Kesilen çağrı" sınırları (Ö-2, Ö-3, birikim)
- `docs/agent-results/NG-534-coe-gnd.md`: bu dosya

Dokunulmadı: `usage.ts`, `ai-reservation-reconcile.ts`, K-591717 (cut satırı AiUsageLog'a yazılmaz), `creditsForUsage` tek kopya.

## Riskler ve sınırlar

- Ö-3 kapsam dışı bırakıldı: cut yolunun canlı DB'de uçtan uca doğrulaması yok; cut→anahtar bağlantısı yalnız birim testte.
- Saat içinde yalnız ilk çağrının provider'ı görünür (Ö-2 kabulü).
- Açık satır birikimi: kesinti sürdükçe modül+amaç çifti başına günde ≈24 satır.
