# NG-501 — genel generateCompletion rezervasyonu: settle + uzlaştırma kapsamı

**Ajan:** be-gnd · **Dal:** `task/ng-501` (origin/dev 4085d616 tabanlı) · **Platform:** sunucu tarafı (Linux/WSL, izole Postgres 16 + pgvector, `127.0.0.1:5651/ng501`)

## Hüküm

Kod ve testler tamam: genel yol artık teslim edilen çağrıya `settle:<module>` yazıyor, uzlaştırıcı M2/M6/M7/M9/M10 rezervasyonlarını kapsıyor, çöküş simülasyonunda ilk koşu 1 iade, ikinci koşu 0 iade yaptı. **`pnpm gate` henüz koşmadı** (bkz. "Açık durum"); PR ve CI sonucu gate'ten sonra eklenecek.

## Ne yapıldı

1. **Settle yazımı (`src/lib/llm.ts`)**: `generateCompletion` içinde `reservation && credits > 0` ise, usage transaction'ının başında `lockTenantCredits` + `settleAiReservation` çağrılıyor. Teslim edilen çağrı artık `settle:<module>` (delta 0) işaretçisi alıyor; uzlaştırıcı onu "çöken çağrı" sanıp iade etmiyor. Teslim edilmeyen çağrı (ör. 400) `refund:<module>` alıyor, settle yazılmıyor.
2. **Uzlaştırıcı kapsamı (`src/lib/ai-reservation-reconcile.ts`)**: `RESERVATION_REF_PATTERNS`'e M2, M6, M7, M9, M10 için `genericReservationRef(module)` = `^<module>:.+:<uuid>$` eklendi. Amaç (purpose) boşluk ve `:` içerebildiği için `.+` kullanıldı. Bilinmeyen modül hâlâ reddediliyor (`assertReconcilable`).
3. **Testler**: birim (`src/lib/llm.generate.test.ts`, `src/lib/ai-reservation-reconcile.test.ts`) ve canlı (`tests/ai-reservation-reconcile.live.test.ts`) — aşağıda sonuçlar.

## Kanıt (ham çıktı)

**Birim (3 dosya):**
```
 Test Files  3 passed (3)
      Tests  80 passed (80)
```

**Tip denetimi ve lint:** `TYPECHECK_EXIT 0` (`tsc --noEmit`), `LINT_EXIT 0` (`eslint`).

**Canlı (izole DB `ng501`):**
```
 ✓ tests/ai-reservation-reconcile.live.test.ts (6 tests)
 ✓ tests/llm-credit-reservation.live.test.ts (7 tests)
 Test Files  2 passed (2)
      Tests  13 passed (13)
```

**Kırmızı → yeşil (önceki oturumda gözlendi):** settle bloğu geçici devre dışı bırakıldığında "delivered M2" canlı testi FAIL verdi; blok geri konunca yeşile döndü. Bu koşunun ham logu bu oturumda saklanmadı; yeniden üretilebilir (settle bloğunu geçici kaldırıp `tests/ai-reservation-reconcile.live.test.ts` koşmak).

**Çöküş simülasyonu (gerçek `reserveAiAction` + `reconcileAiReservations`, ham SELECT = Prisma `$queryRaw`):**
```
reserveAiAction -> true price 1
--- BEFORE reconcile (crashed reservation open): 2 rows, balance 9
  usage:M2         delta=  -1 refId=M2:concept_note_draft:668859dc-bd79-4685-85da-a095d4d17016
  purchase         delta=  10 refId=null
FIRST run: {"candidates":1,"refunded":1,"failed":0,"settledMeanwhile":0,"alreadyClosed":0}
--- AFTER first reconcile: 3 rows, balance 10
  usage:M2         delta=  -1 refId=M2:concept_note_draft:668859dc-bd79-4685-85da-a095d4d17016
  purchase         delta=  10 refId=null
  refund:M2        delta=   1 refId=M2:concept_note_draft:668859dc-bd79-4685-85da-a095d4d17016
SECOND run: {"candidates":0,"refunded":0,"failed":0}
--- AFTER second reconcile (must not change): 3 rows, balance 10
```
Yorum: süreç rezervasyondan sonra öldü (settle/refund yok) → ilk koşu tam 1 iade yaptı, bakiye 9'dan 10'a döndü; ikinci koşu 0 aday, 0 iade, satır sayısı 3'te sabit.

## Değişen dosyalar

- `src/lib/llm.ts` (+8)
- `src/lib/ai-reservation-reconcile.ts` (+12)
- `src/lib/ai-reservation-reconcile.test.ts` (54 satır değişiklik)
- `src/lib/llm.generate.test.ts` (+36)
- `tests/ai-reservation-reconcile.live.test.ts` (+94)
- `docs/agent-results/NG-501-be-gnd.md` (bu dosya)

Toplam kod: 197 ekleme, 7 silme (5 dosya).

## Riskler

- **Dağıtım sırası:** uzlaştırıcının `--since` değeri settle işaretçisinin gerçek dağıtım zamanı olmalı; CLI'deki taban (`SETTLE_MARKER_FLOOR`, 2026-12-08T10:07:31Z) yalnızca alt sınır. Bu tarihten önce teslim edilmiş ama işaretçisiz çağrılar iade edilmemeli; `--since` bunu sağlamalı.
- **Kilit süresi:** settle, usage transaction'ı içinde tenant kilidi altında yazılıyor; aynı kiracıda yoğun eşzamanlı AI çağrısı kilit bekleyebilir (kısa işlem, ölçülmedi).
- **Pattern genişliği:** `.+` purpose ile kabul ediyor; başka bir modül kendi refId biçimini `<MOD>:...:<uuid>` yapıp `usage:M2` altında yazarsa M2 olarak yakalanabilir. Canlı testte `M10` refId'si `usage:M2` altında atlanıyor (test var), ama genel bir yasak yok.

## Açık sorular

- Yok (birleştirme lider tarafından yapılacak; PR dev'e).

## Açık durum

- `pnpm gate`: önceki denemede (1) ağaç kirliydi (çalışma ağacı dışı checkout artefaktları, sonra temizlendi), (2) worktree `.git` dosyası UNC yolu nedeniyle WSL git'i okuyamadı (yerel olarak WSL yoluna çevrildi), (3) origin erişimi bu nedenle doğrulanamadı. Gate'in tam sonucu bu dosyanın bir sonraki güncellemesinde yazılacak.
- `npm run results:index` yok; atlandı.

## Sonraki adım

1. `pnpm gate` (E2E_PORT=3151) tamamlanınca sonucu bu dosyaya ekle.
2. `task/ng-501` push + PR → dev (CI yeşil olunca). Birleştirme lider.
