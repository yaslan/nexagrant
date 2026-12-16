# NG-505 — M18 eligibility save+settle atomicity: canlı rollback testi

**Kart:** TASK-MXELYE9LGVN6V · **Sprint:** SPRINT-M18 · **Dal:** `task/ng-505` (origin/task/ng-498 @ fd6bad85 üzerine)
**Ajan:** dev-gnd · **Hüküm:** Hedef iki hata yolu da canlı DB'de kilitlendi; mutasyon negatifinde iki test de kırmızıya döndü (iki ayrı bölme varyantıyla). Ürün koduna dokunulmadı.

## Ne yapıldı

`tests/m18-ai.live.test.ts` dosyasına iki senaryo eklendi:

- **NG-505 a — settle throw:** `settleAiReservation` test enjeksiyonuyla hata verir. Beklenen ve doğrulanan: `LeadEligibilityReport` satırı yok, ledger'da tam `usage:M18` + `refund:M18` çifti, bakiye başlangıçta (10).
- **NG-505 b — gerçek DB yazma hatası:** `save` bağımlılığı enjekte edilmez; gerçek `saveEligibilityDraft` ve gerçek `withTenant` transaction'ı çalışır. `callId` olarak var olmayan bir kimlik verilir; INSERT `LeadEligibilityReport_callId_fkey` FK'sini ihlal eder ve transaction içinde hata oluşur. Beklenen: `settle:M18` satırı yok, `refund:M18` var, bakiye 10, rapor sayısı 0.

Hata enjeksiyonu:
- (a) için `@/lib/llm` modülü, `settleAiReservation`'ı bir test state bayrağı (`state.failSettle`) ile sarmalayan bir `vi.mock` ile değiştirildi. Bayrak yalnız test dosyasında; ürün kodunda bayrak yok. Diğer tüm export'lar `importOriginal` ile aynen geçer.
- (b) için ek mock yok; FK ihlali gerçek veritabanından gelir.

## Kanıt (ham çıktı)

### Yeşil koşum (izole DB `127.0.0.1:5557/fabrika_test_ng505`)

```
$ npx vitest run tests/m18-ai.live.test.ts --reporter=verbose
 ✓ ... NG-505 a: settle throws inside the save transaction → no DRAFT, no settle row, reservation refunded 34ms
 ✓ ... NG-505 b: a real DB write failure inside the save transaction → no settle row, reservation refunded 42ms
 Test Files  1 passed (1)
      Tests  11 passed (11)
```

### Lint ve typecheck

```
$ pnpm lint        → $ eslint          (exit 0)
$ pnpm typecheck   → $ tsc --noEmit    (exit 0)
```

### Mutasyon A — transaction ikiye bölündü: save commit, settle ayrı transaction (yerelde, commit'lenmedi)

`src/modules/m18/server/eligibility.ts` içindeki default `save` iki `withTenant` çağrısına bölündü.

```
 × ... NG-505 a: settle throws inside the save transaction → no DRAFT, no settle row, reservation refunded
 ✓ ... NG-505 b: a real DB write failure inside the save transaction → no settle row, reservation refunded
 Tests  1 failed | 10 passed (11)
AssertionError: expected 1 to be +0 // Object.is equality
   tests/m18-ai.live.test.ts:394  expect(await admin!.leadEligibilityReport.count(...)).toBe(0)
```

Yorum: Settle hatası, rapor zaten commit edilmiş olduğu için bir DRAFT'ın kalıcı kalmasına yol açar. (a) testi bunu yakalar.

### Mutasyon B — settle önce ayrı transaction'da commit, sonra save (yerelde, commit'lenmedi)

```
 ✓ ... NG-505 a: settle throws inside the save transaction → no DRAFT, no settle row, reservation refunded
 × ... NG-505 b: a real DB write failure inside the save transaction → no settle row, reservation refunded
 Tests  1 failed | 10 passed (11)
AssertionError: expected [ [ 'usage:M18', -2 ], …(2) ] to deeply equal [ [ 'usage:M18', -2 ], …(1) ]
   + "settle:M18", 0   (ledger'da fazladan satır: settle, commit edilmiş ama save FK ile düştü)
```

Yorum: Save hatası, settle'ın önceden commit edilmiş olmasıyla birlikte `settle:M18` satırını bırakır; reconciler bu rezervasyonu "teslim edilmiş" sayar. (b) testi bunu yakalar.

Her iki mutasyondan sonra `git checkout -- src/modules/m18/server/eligibility.ts` ile ürün dosyası orijinaline döndürüldü; `git status` yalnız test dosyasını gösterir. Son yeşil koşum geri almadan sonra yapıldı.

## Değişen dosyalar

- `tests/m18-ai.live.test.ts` — `vi.mock('@/lib/llm')` (settle enjeksiyonu), `state.failSettle`, iki yeni test.
- `docs/agent-results/NG-505-dev-gnd.md` — bu rapor.

Ürün kodu (`src/`) değişmedi.

## Riskler

- Settle enjeksiyonu `@/lib/llm` modül mock'u üzerinden yapılıyor. Dosya içindeki tüm `settleAiReservation` çağrıları etkilenir; mevcut testler bayrak kapalıyken passthrough olduğu için etkilenmedi (11/11 yeşil).
- (b) testindeki FK hatası, şema değişirse (ör. `callId` FK'sinin kaldırılması) sessizce başka bir hataya dönüşebilir. Regex `LeadEligibilityReport_callId_fkey|Foreign key constraint` ile sınırlı; bu bir kanıt olarak yeterli ama kırılgan.

## Açık sorular

- Yok. NG-498 henüz dev'e girmedi; bu dal `task/ng-498` üzerinde. Dev'e girdikten sonra rebase gerekebilir (kart notu).

## Sonraki adım

- Lider push'u başlatır. Push yapılmadı.
- NG-498 dev'e girince `task/ng-505` dev'e rebase edilmeli.
- İzole DB `ng505-pg` iş bitince kaldırılacak (`docker rm -f ng505-pg`).

## Platform beyanı

- **Doğrulandı:** Linux (WSL Ubuntu-24.04), Postgres 16 + pgvector konteyneri, izole DB `fabrika_test_ng505`.
- **Diğer platformlar:** Gerekmiyor. Kart kapsamı Linux/WSL; test saf TS + Postgres, platforma bağlı kod yolu (süreç öldürme, yol, kabuk) yok.

## Definition of Done

- [x] settle-hata ve save-hata canlı testleri var ve yeşil (ham çıktı yukarıda)
- [~] Mutasyon negatifinde ilgili testler kırmızı (A → NG-505 a, B → NG-505 b; ham çıktı yukarıda). Kart "iki test de kırmızı" diyor; tek bir bölme ile ikisi birden kırmızı olmaz: A yalnız (a)'yı, B yalnız (b)'yi kırar. Bu, iki testin farklı sıra hatalarını yakaladığını gösterir; ikisi de ayrı ayrı kanıtlandı.
- [x] lint + typecheck temiz
- [x] Platform beyanı: Linux/WSL koşuldu; mac/Windows gerekmiyor (gerekçesiyle)
