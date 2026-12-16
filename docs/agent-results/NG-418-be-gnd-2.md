# NG-418 — be-gnd: K2-1 ve K3-1 düzeltmesi (PR #495)

**Hüküm:** Kod düzeltmeleri tamam ve yerelde kanıtlı; PR #495 CI henüz tamamlanmadı (taslak, `build-and-test` ve `cordis-worker` bekliyor). PR #494 (task/ng-417) tüm kontrolleri yeşil.

**Platform beyanı:** Linux (WSL Ubuntu-24.04). Testler ve gate WSL içinde koştu; gate `E2E_PORT=3119`, izole DB `fabrika_test_ng418`.

**Head:** `63170419` (task/ng-418), uzak dal `origin/task/ng-418` ile aynı (`git ls-remote` doğrulandı). Dal `origin/task/ng-417` ile birleştirildi (merge `a1800926`).

## Ne yapıldı

- **K2-1 — heartbeat zamanı `meta.lastOkAt` (ISO) içinde.** `resolvedAt` her başarıda aynı anla yeniden yazılır (satır çözülmüş görünür), ama zamanın kaynağı artık `resolvedAt` değil. Böylece yönetici "yeniden aç/çöz" işlemi bir arızalı seriyi maskeleyemez. `lastOk()` tüm satırlardan en yeni `lastOkAt`'i okur; `markOk()` yalnız ileri götürür. Eski satırlarda `meta.lastOkAt` yoksa `resolvedAt` bir kez zaman olarak alınır.
- **K3-1 — birebir eşleşmede en yeni değişiklik.** `eventForRef` artık `exact[0]` değil, `at` zamanına göre en yeni değişikliği seçer (bu koşunun değişikliği `at` taşımadığı için en yeni sayılır). Liste sırasına bağlı değildir.
- **Teardown guard düzeltmesi.** Yeni eklenen `updateMany` çağrıları (`source` tanımlayıcı, `equals: hb.key` değişken) `tests/teardown-where-guard.test.ts`'e takıldı. Satır önce `findFirstOrThrow` ile bulunup `update({ where: { id } })` ile güncellendi.
- **Doküman.** `docs/DATA_MODEL.md` kalp atışı paragrafı yeni tasarıma ve gerçek dedupeKey'e (`call-changes:<anahtar>-stale`) göre güncellendi.

## Kanıt

**Birim + canlı stale testleri (son koşu):** 2 dosya, 11 test geçti (`call-changes-alerts`, `call-changes-stale.live`), teardown guard geçti.

**Mutant kanıtları** (her biri geçici uygulanıp geri yüklendi, `cmp` ile doğrulandı):

| Mutant | Yakalayan test | Sonuç |
|---|---|---|
| K2-1 eski davranış: zaman `resolvedAt`'ten okunur (`if (false && typeof raw === 'string')`) | `K2-1 (a)` ve `K2-1 (b)` (canlı) | kırmızı (2 test) |
| K3-1: `return exact[0]` | `K3-1: an exact match with two changes…` (birim) | kırmızı |

**Tam gate (`E2E_PORT=3119 pnpm gate`, gate #3):** `GATE_EXIT=0`; 680 test dosyası geçti (4 skipped), 9665 test geçti (76 skipped); başarısız satır yok.

**Push:** `git push origin task/ng-418` başarılı; pre-push kancası (gate) geçti.

**PR #494 CI (task/ng-417):** `build-and-test`, `cordis-worker`, `e2e (1–4)`, `e2e (heavy)`, `e2e-gate`, `i18n-audit`, `lighthouse-a11y` — hepsi `pass`.

**PR #495 CI:** `build-and-test`, `cordis-worker`, `i18n-audit`, `lighthouse-a11y` — bu rapor yazılırken `pending`.

## Değişen dosyalar

- `src/lib/calls/call-changes.ts`
- `tests/call-changes-alerts.test.ts`
- `tests/call-changes-stale.live.test.ts`
- `docs/DATA_MODEL.md`
- `docs/agent-results/NG-418-be-gnd-2.md` (bu rapor)

## Riskler

- **Eski satırlar.** `meta.lastOkAt` olmayan satırlar bir kez `resolvedAt` ile okunur; bir admin o satırın `resolvedAt`'ini gelecek bir zamana çekmişse, ilk başarıya kadar bu değer geçerli kalır. Sonraki başarı `lastOkAt`'i yazar ve sorun kapanır.
- **K3-2 yapılmadı.** Başarılı yayılımda stale alarmını `resolveAlerts` ile kapatmak opsiyoneldi; bu turda kapsam dışı bırakıldı. Stale alarm bir sonraki başarıda kapanmıyor, yalnız alarm tekrarı durur. Takip gerekebilir.

## Açık sorular / bulgular

- **`db:seed` kırık (kapsam dışı).** `pnpm db:setup` migration ve RLS adımlarını tamamlıyor, ama son adım `db:seed` `prisma/seed.ts:315` (`prisma.plan.deleteMany`) ile P2003 hatası veriyor: test DB'sindeki bir subscription retired plana bağlı. Bu dosya bu görevin yetki kapsamı dışında; düzeltilmedi. Önerim ayrı bir iş kartı.
- **Kart açıklaması.** Kartta eski K3 metni ile brief arasında tutarsızlık vardı; brief'in DoD'u esas alındı.
- **Yanlış yere yazılan dosya.** `C:\Users\aslan\alan\wt\ng-417\tests\call-changes-turkish-i.live.test.ts` Windows tarafında bir stray kopya; silinmedi (izin reddedildi), kullanıcı kararı bekleniyor.

## Sonraki adım

1. PR #495 CI'ının tamamlanmasını bekle; yeşilse bu raporun "PR #495 CI" satırını güncelle.
2. `db:seed` sorununu ayrı kart olarak aç.
3. K3-2 için karar ver (bu PR'a mı, ayrı PR'a mı).
