---
görev: TASK-MXJ7TBF1PQDJM (NG-542) — opt-out onay sayfası doneKind'i imzalı token'dan alsın (crw2 Bulgu 3)
kod: NG-542
ajan: fe-gnd
hüküm: BEKLİYOR — kod + testler tamam (birim, e2e 3/3, typecheck/lint/i18n temiz; fix1'de Ö-1 mutasyon kanıtı eklendi). Push sonucu: bkz. fix1 raporu (NG-542-fe-gnd-fix1.md).
tip: fix (web, email opt-out sayfası)
platform: Linux (WSL Ubuntu-24.04). Kod platforma bağlı değil (saf web/Next.js sayfası + HMAC doğrulama). Windows/mac'te koşulmadı: koşulamadı — yalnız WSL'de çalıştırıldı.
sürüm: task/ng-542 — ilk commit cbf038ba (taban origin/dev 5a66d1fc); düzeltme commit'i 45143352 (fix1)
---

# NG-542 — opt-out onay sayfasında doneKind imzalı token'dan

## Ne yapıldı

- `src/lib/email/opt-out.ts`: `optOutDoneKind(query, secret)`. `status=done` ise `doneKind` yalnız `t` (imzalı token) doğrulanarak çıkarılır; `k` parametresi okunmaz. Geçersiz token / secret yok / `status` done değil → `null`.
- `src/app/[locale]/(public)/email-opt-out/page.tsx`: eski `query.k === 'decline' ? ...` satırı kaldırıldı.
- fix1 (Ö-3): token bir kez doğrulanır; `optOutDoneKindOf(query, verified)` doneKind'i doğrulanmış sonuçtan türetir. `optOutDoneKind` sözleşmesi ve `status=done` kapısı aynen korundu (`optOutDoneKind` artık `optOutDoneKindOf`'u çağırıyor).
- Eski bağlantılar (`status=done&k=…&t=…`) çalışmaya devam eder: `t` zaten redirect'te taşınıyor, `k` yok sayılır.
- Davranış farkı (bilinçli): `status=done` ama geçerli token yoksa eskiden "done" metni gösteriliyordu; artık geçersiz-bağlantı sayfası gösteriliyor.
- i18n: yeni anahtar yok.

## Testler

- Birim: `src/lib/email/__tests__/opt-out-done-kind.test.ts` (8 test). fix1'de bir test etiketi düzeltildi: "(mutation guard)" → "function-level guard: optOutDoneKind ignores a hand-edited k ...". Etiket artık yalnız fonksiyon düzeyini iddia ediyor; sayfa düzeyi koruması e2e'dedir.
- E2E: `tests/e2e/ng542-done-kind-from-token.spec.ts` (3 test, Chromium).

## Kanıt (ham çıktı)

### Ö-1 — sayfa düzeyi `k` regresyonu e2e'de yakalanıyor mu (fix1)

Mutasyon M1: `page.tsx`'te doneKind satırı geçici olarak eski haliyle değiştirildi:
```
const doneKind: OptOutKind | null = query.status === 'done' ? (query.k === 'decline' ? 'decline' : 'unsubscribe') : null; // MUTATION M1 (temporary)
```
Koşu (izole DB `fabrika_test_ng542`, 127.0.0.1:5542; E2E_PORT=55700):
```
== e2e [M1] E2E_PORT=55700 ==
✓  1 [chromium] › decline: real confirm → button → result page shows the decline copy from the token
✘  2 [chromium] › tests/e2e/ng542-done-kind-from-token.spec.ts:57:5 › tampered k=u on a decline result page keeps the decline copy (10.7s)
✓  3 [chromium] › tests/e2e/ng542-done-kind-from-token.spec.ts:64:5 › tampered k=d on an unsubscribe result page keeps the unsubscribe copy (755ms)
    Error: expect(locator).toBeVisible() failed
    Expected: visible
    Error: element(s) not found
    > 60 |   await expect(page.getByRole('heading', { name: DECLINE_DONE })).toBeVisible();
1 failed
2 passed (21.1s)
E2E_EXIT_M1=1
```
Satır geri alındı (`optOutDoneKindOf(query, verified)`), aynı spec yeniden koşuldu:
```
== e2e [GREEN] E2E_PORT=55700 ==
✓  1 decline: real confirm → button → result page shows the decline copy from the token (1.7s)
✓  2 tampered k=u on a decline result page keeps the decline copy (642ms)
✓  3 tampered k=d on an unsubscribe result page keeps the unsubscribe copy (629ms)
3 passed (8.0s)
E2E_EXIT_GREEN=0
```
Sonuç: Ö-1 kapandı. Sayfa düzeyindeki `k` regresyonunu yalnız e2e yakalar; birim test (fonksiyon düzeyi) bunu yakalamaz, bu beklenen ve belgelenmiş bir ayrımdır.

### Lint / typecheck / test (son kod, commit 45143352 öncesi çalışma ağacı)
```
== lint ==  LINT_EXIT=0
== typecheck ==  TYPECHECK_EXIT=0
== test ==  Test Files 795 passed | 4 skipped (799)
            Tests 11040 passed | 76 skipped (11116)
            TEST_EXIT=0
```
Commit öncesi kancalar (eslint + tsc, staged kapsam) WSL git'te geçti: `✓ Kapı temiz (staged kapsamı).`

### İlk tur (cbf038ba) kanıtı
```
$ pnpm typecheck   → TC_EXIT=0
$ pnpm lint        → LINT_EXIT=0
$ pnpm i18n:check  → I18N_EXIT=0
$ pnpm db:setup    → DBSETUP_EXIT=0  (fabrika_test_ng542, 127.0.0.1:5542)
e2e (ilk tur): 3 passed (8.4s)
```

## Push (gate) — DURUM: bkz. fix1 raporu

- Push `setsid nohup` ile ayrık betikle başlatılır; sonuç (`PUSH_EXIT`, `git ls-remote origin refs/heads/task/ng-542`) fix1 raporunda yazılır.

## Değişen dosyalar

- `src/lib/email/opt-out.ts` (+ `optOutDoneKind`, `optOutDoneKindOf`)
- `src/app/[locale]/(public)/email-opt-out/page.tsx` (k okuması yok; tek token doğrulaması)
- `src/lib/email/__tests__/opt-out-done-kind.test.ts` (yeni; etiket düzeltildi)
- `tests/e2e/ng542-done-kind-from-token.spec.ts` (yeni)
- `docs/agent-results/NG-542-fe-gnd.md` (bu rapor)

## Riskler

- Geçersiz token + `status=done` artık "geçersiz bağlantı" sayfası gösteriyor. Üretilen tüm done bağlantıları token taşıdığı için normal akış etkilenmez.
- Görsel değişiklik yok; a11y ve responsive (390/768/1440) için yeni UI yok, kontrol edilmedi.
- Worktree'de Windows'ta görülen `.claude/skills|.gemini|.qwen` "M" kayıtları symlink kaynaklı; commit'e dahil edilmedi.

## Açık sorular

- Yok.
