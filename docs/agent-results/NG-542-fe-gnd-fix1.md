---
görev: TASK-MXJ7TBF1PQDJM (NG-542#fix1) — PR #611 inceleme düzeltme turu (Ö-1, Ö-2, Ö-3)
kod: NG-542
ajan: fe-gnd
hüküm: DÜZELTME TAMAM — Ö-1 kanıtlandı (M1 e2e KIRMIZI → geri alınınca YEŞİL), Ö-3 uygulandı, Ö-2 rapor commit'lendi; lint/typecheck/test yeşil. Push sonucu: aşağıdaki "Push" bölümü.
tip: fix (düzeltme turu, web, email opt-out sayfası)
platform: Linux (WSL Ubuntu-24.04). Kod platforma bağlı değil; Windows/mac'te koşulamadı (gerekçe: yalnız WSL'de izole DB ve Playwright e2e kuruldu).
---

# NG-542#fix1 — inceleme (REVIEW-NG542-crw-gnd) düzeltme turu

Kaynak: `docs/agent-results/REVIEW-NG542-crw-gnd.md`, hüküm DÜZELTME GEREKLİ, bloke eden bulgu yok.

## Ne yapıldı

| Bulgu | Durum | Yapılan |
|---|---|---|
| Ö-1 (ORTA) sayfa düzeyi `k` regresyonu yalnız e2e'de | KAPANDI (kanıtlı) | M1 mutasyonu e2e'de KIRMIZI; satır geri alınınca YEŞİL. Ham çıktı aşağıda. Birim test etiketi ("mutation guard") fonksiyon düzeyini anlatacak biçimde düzeltildi (`opt-out-done-kind.test.ts:36`). |
| Ö-2 (ORTA) geliştirici raporu commit'te yok | KAPANDI | `docs/agent-results/NG-542-fe-gnd.md` dala eklendi, Ö-1 kanıtı içinde. |
| Ö-3 (DÜŞÜK) token iki kez doğrulanıyor | KAPANDI | `optOutDoneKindOf(query, verified)` eklendi; sayfa token'ı bir kez doğrular, doneKind doğrulanmış sonuçtan türer. `optOutDoneKind` sözleşmesi ve `status=done` kapısı korundu (`optOutDoneKind` artık `optOutDoneKindOf`'u çağırır). |
| Ö-4 (ölü `k` üretimi) | DOKUNULMADI (kapsam dışı) | — |
| Ö-5 (`kind!` / `process.env` test stili) | DOKUNULMADI (kapsam dışı) | — |

Seçim notu (geri alınabilir): Ö-3 için yeni fonksiyonu ayrı export ettim (`optOutDoneKindOf`); eski imza bozulmadı, birim testleri değişmeden geçti.

## Kanıt (ham çıktı)

### Ö-1 — M1 mutasyonu

Mutasyon: `page.tsx` doneKind satırı geçici olarak eski haline döndürüldü:
```
const doneKind: OptOutKind | null = query.status === 'done' ? (query.k === 'decline' ? 'decline' : 'unsubscribe') : null; // MUTATION M1 (temporary)
```
Koşu (izole DB `fabrika_test_ng542`, 127.0.0.1:5542; E2E_PORT=55700, boş port):
```
== e2e [M1] E2E_PORT=55700 ==
✓  1 [chromium] › tests/e2e/ng542-done-kind-from-token.spec.ts:45:5 › decline: real confirm → button → result page shows the decline copy from the token (1.8s)
✘  2 [chromium] › tests/e2e/ng542-done-kind-from-token.spec.ts:57:5 › tampered k=u on a decline result page keeps the decline copy (10.7s)
✓  3 [chromium] › tests/e2e/ng542-done-kind-from-token.spec.ts:64:5 › tampered k=d on an unsubscribe result page keeps the unsubscribe copy (755ms)
    Error: expect(locator).toBeVisible() failed
    Expected: visible
    Error: element(s) not found
    > 60 |   await expect(page.getByRole('heading', { name: DECLINE_DONE })).toBeVisible();
    > 61 |   await expect(page.getByRole('heading', { name: UNSUB_DONE })).toHaveCount(0);
1 failed
2 passed (21.1s)
E2E_EXIT_M1=1
```
Satır geri alındı (`const doneKind: OptOutKind | null = optOutDoneKindOf(query, verified);`), aynı spec yeniden koşuldu:
```
== e2e [GREEN] E2E_PORT=55700 ==
✓  1 [chromium] › decline: real confirm → button → result page shows the decline copy from the token (1.7s)
✓  2 [chromium] › tampered k=u on a decline result page keeps the decline copy (642ms)
✓  3 [chromium] › tampered k=d on an unsubscribe result page keeps the unsubscribe copy (629ms)
3 passed (8.0s)
E2E_EXIT_GREEN=0
```

Not: ilk M1 denemesinde `E2E_PORT=55600` meşgul çıktı (`EADDRINUSE`); betik port seçimini `/dev/tcp` ile düzeltip 55700'de yeniden koştu. Her iki denemenin de koşuyu etkilemediği log'da görünür; geçerli kanıt yukarıdaki iki koşudur.

### Lint / typecheck / test (düzeltilmiş kod, commit öncesi çalışma ağacı)
```
== lint ==       LINT_EXIT=0
== typecheck ==  TYPECHECK_EXIT=0
== test ==       Test Files  795 passed | 4 skipped (799)
                 Tests  11040 passed | 76 skipped (11116)
                 TEST_EXIT=0
```

### Commit'ler
- `45143352 fix(email): verify the opt-out token once; done kind from it (NG-542 fix1)` — `page.tsx`, `opt-out.ts`, `opt-out-done-kind.test.ts`. Kancalar (eslint + tsc, staged kapsam) geçti: `✓ Kapı temiz (staged kapsamı).` Commit WSL git'ten yapıldı; Windows git'te eslint `node_modules`'u bulamadığı için kanca düştü (`--no-verify` KULLANILMADI).
- Docs commit: `docs/agent-results/NG-542-fe-gnd.md` + bu rapor (aşağıda hash).

## Değişen dosyalar

- `src/app/[locale]/(public)/email-opt-out/page.tsx` (token tek doğrulama; import `optOutDoneKindOf`)
- `src/lib/email/opt-out.ts` (+ `optOutDoneKindOf`; `optOutDoneKind` onu çağırır)
- `src/lib/email/__tests__/opt-out-done-kind.test.ts` (etiket)
- `docs/agent-results/NG-542-fe-gnd.md` (yeni, Ö-2)
- `docs/agent-results/NG-542-fe-gnd-fix1.md` (yeni, bu rapor)

## Push

- Push `setsid nohup` ile ayrık betikle başlatıldı (timeout yok); betik `PUSH_EXIT=$?` yazar. Log: `/home/aslan/ng542-push2.log` (WSL) = `~/ng542-push2.log`.
- Sonuç: bu rapor push bitince güncellenecek; kesin sonuç `PUSH_EXIT`, `git ls-remote origin refs/heads/task/ng-542` çıktısı ve gate log'udur.
- Merge YAPILMADI.

## Riskler

- Sayfa düzeyi `k` koruması yalnız e2e ile yakalanır (fonksiyon birim testi bunu yakalamaz). Bu bilinçli ayrım; e2e spec'i CI'da da koşuyor.
- Ö-4 (üretici hâlâ `k` yazıyor) bilinçli olarak bırakıldı: eski `k=decline` bekleyen testler (`ng54-first-contact-copy.spec.ts`, `email-opt-out.live.test.ts`) bağımlı.

## Açık sorular

- Yok.

## Sonraki adım

1. Push bitince `PUSH_EXIT=0` ve `git ls-remote` ile doğrula (betik sonucu).
2. PR #611 CI `build-and-test` sonucunu kontrol et; merge YAPMA.
