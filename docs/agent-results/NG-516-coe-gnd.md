# NG-516 — M18 kişi gizleme, Faz 1 (sunucu) · coe-gnd

**Kart:** TASK-MXEXFFTK7X8S · **Sprint:** NG-S1-FAZ3-ORTAK · **Dal:** `task/ng-516` (taban `origin/dev` f4901a7c, PR #572 birleşmiş hâli)
**Patron kararı:** K-591271 = A — yalnız gizle, **geri alma yok**. Kalıcı silme mevcut 180 gün purge'üne bırakıldı.
**Kapsam dışı:** Faz 2 (UI "Kişiyi kaldır" düğmesi/diyaloğu) — fe-gnd'ye ayrılmış.

## Platform beyanı

- **Test edildi:** Linux (WSL Ubuntu-24.04), worktree `~/alan/FONBRIDGE-ng516`, izole Postgres (pgvector:pg16, `127.0.0.1:5616`).
- **Test edilmedi:** macOS, Windows-yerel. Yol ayrımına duyarlı kod yok; bu iş Windows/mac'te koşturulmadı, bu yüzden o platformlar için iddia yok.

## Ne yapıldı

1. `src/modules/m18/server/lead-contact-hide.ts` — saf `hideLeadContact(tx, tenantId, actorId, leadContactId, now)`:
   - `LeadContactIdSchema.parse` (yanlış kimlik DB'ye gitmeden fırlar).
   - `updateMany` `where: { id, tenantId, deletedAt: null }`, `data: { deletedAt: now, deletionReason: 'admin_hidden' }`.
   - Sayı 1 ise `AuditEvent` `lead_contact.hidden` (`target` = kişi id, `data: { reason }`; ad/e-posta/telefon yazılmaz) → `hidden`.
   - Değilse `findFirst` → `already_hidden` (ikinci denetim satırı yok) veya `not_found`.
2. `src/app/[locale]/(app)/[workspace]/musteri-hatti/actions.ts` — `hideLeadContactAction` (aşağıda imza).
3. `src/lib/lead-contact/retention.ts` — Ö-3: tenant catch içinde `recordAlert` try/catch ile sarıldı; alarm yazılamazsa `logger.error('[lead-contact-purge] could not record the SystemAlert for a failed tenant', …)` ve döngü sürer.
4. `src/lib/jobs/tasks/lead-contact-purge.ts` — doc yorumu (gizleme `deletedAt` yazar).
5. Ö-2 kilit testi (`tests/lead-contact/purge-job-alerts.test.ts`) — `LeadContactPurgeError` iş seviyesinde `recordAlert` çağırmaz; `logger.error` çağrılır.
6. Faz 3 belgesi: `docs/DATA_MODEL.md` (yanlış "Açık boşluk / NG-496 gizleme yok" maddesi kaldırıldı; `lead_contact.hidden`, geri alma yok, purge yolu yazıldı) ve `docs/adr/ADR-0010-tenant-export-and-deletion.md` (kişi düzeyi gizleme notu).
7. `tests/where-guard-src.test.ts` — iki açıklamalı kayıt (`{ id }`, `{ tenantId }` kısayolları) eklendi; `updateMany` filtresi her iki değeri de sabit/oturumdan alıyor.

### Server action imzası (Faz 2 için)

```ts
export async function hideLeadContactAction(
  input: unknown,            // { leadContactId: string }  (zod: LeadContactIdSchema)
): Promise<ActionResult<{ status: 'hidden' | 'already_hidden' }>>
// hata kodları: NOT_FOUND (kişi yok / başka kiracı), ve invalidOrFailed'ın standart kodları
// yetki: assertModuleWrite('M18') + requireTenantAction({ can: 'client_pipeline_admin' })
// (TENANT_OWNER, TENANT_ADMIN)
```

### i18n anahtar önerisi (Faz 2, iki dile de eklenmeli)

- `musteriHatti.hide.button` — "Kişiyi kaldır" / "Remove contact"
- `musteriHatti.hide.confirmTitle` — "Bu kişi gizlensin mi?" / "Hide this contact?"
- `musteriHatti.hide.confirmBody` — "Kişi listelerden ve yeni temas kayıtlarından çıkar. Bu işlem geri alınamaz; kişi 180 gün sonra kalıcı olarak silinir." / "The contact is removed from lists and new contact logs. This cannot be undone; the contact is permanently deleted after 180 days."
- `musteriHatti.hide.success` — "Kişi gizlendi." / "Contact hidden."
- `musteriHatti.hide.alreadyHidden` — "Bu kişi zaten gizli." / "This contact is already hidden."

Faz 1'de kullanıcıya görünen yeni metin yok.

## Kanıt (ham çıktı)

**Kırmızı faz (uygulama öncesi):** birim ve Ö-3 testleri uygulama yokken düştü (`hideLeadContact` ve `retention` alarm sarmalaması yoktu); koşu sonucu oturumda kaydedildi. Ö-2 testi mevcut kodda zaten geçiyordu — kilit (lock-in) testi, kırmızı→yeşil değil.

**Yeşil faz — hedef testler (7 dosya):**

```
 ✓ tests/lead-contact/retention-alert-failure.test.ts (2 tests) 5ms
 ✓ tests/lead-contact/purge-job-alerts.test.ts (2 tests) 6ms
 ✓ tests/admin-cordis-k2-replace-failed.live.test.ts (2 tests) 103ms
 ✓ tests/jobs-enqueue-force.live.test.ts (5 tests) 756ms
 ✓ tests/lead-contact/hide-lead-contact.live.test.ts (9 tests) 362ms
 ✓ tests/where-guard-src.test.ts (3 tests) 2163ms
 Test Files  7 passed (7)
      Tests  27 passed (27)
```

**Tam paket (`pnpm test`):**

```
 Test Files  760 passed | 4 skipped (764)
      Tests  10629 passed | 76 skipped (10705)
```

**Lint / typecheck:** `LINT_EXIT=0`, `TC_EXIT=0` (`pnpm lint`, `pnpm typecheck` → `tsc --noEmit`).

**Düzeltilen ilk koşu hataları (kayıt için):**

- `where-guard-src`: `lead-contact-hide.ts:43 { id }` ve `{ tenantId }` kısayolları açıklamasız → iki açıklamalı kayıt eklendi.
- `admin-cordis-k2-replace-failed.live` ve `jobs-enqueue-force.live`: DB adı `ng516` yazmayı reddetti (`fabrika_test_ng<n>` bekleniyor) → DB `fabrika_test_ng516` olarak yeniden kuruldu, `pnpm db:setup` yeniden koştu (`db-setup: done (127.0.0.1:5616/fabrika_test_ng516)`). `.env` commit'e girmez.

**Gate:** `pnpm gate` çalıştırılmadı; kanca `git push` sırasında tam gate'i koşturacak (sıra bekleyebilir). Sonucu push çıktısından izleyeceğim.

## Değişen dosyalar

- `src/modules/m18/server/lead-contact-hide.ts` (yeni)
- `src/modules/m18/server/lead-contact-hide.test.ts` (yeni, 4 birim testi)
- `tests/lead-contact/hide-lead-contact.live.test.ts` (yeni, 9 canlı test)
- `tests/lead-contact/retention-alert-failure.test.ts` (yeni, Ö-3)
- `tests/lead-contact/purge-job-alerts.test.ts` (yeni, Ö-2)
- `src/app/[locale]/(app)/[workspace]/musteri-hatti/actions.ts`
- `src/lib/lead-contact/retention.ts`
- `src/lib/jobs/tasks/lead-contact-purge.ts`
- `tests/where-guard-src.test.ts`
- `docs/DATA_MODEL.md`
- `docs/adr/ADR-0010-tenant-export-and-deletion.md`
- `docs/agent-results/NG-516-coe-gnd.md` (bu dosya)

## Riskler

- **Gizli kişi hâlâ `Deal.primaryContactId` üzerinden görünebilir.** `src/modules/m18/server/intake-repo.ts` (`findLanded`, ~satır 49–56) fırsatın `primaryContactId` değerini döndürüyor. Gizli kişinin id'si bu yoldan sızabilir. Bugün hiçbir UI `primaryContact` okumuyor (`src/app` taramasında yok), ama bu değiştirilmedi.
- **DSAR dışa aktarması gizli kişiyi verir.** `src/lib/lead-contact/single-export.ts` `deletedAt` filtrelemez. Bu bilinçli bırakıldı: erişim başvurusu gizlemeden etkilenmemeli; yine de kararı patron/avukat onaylamalı.
- **Canlı purge testi kiracılar arası global koşar.** `hide-lead-contact.live.test.ts` purge'ü tüm kiracılarda çalıştırır; aynı anda koşan `export-purge.live` ile çakışma riski var (gözlenmedi, tekrarlanan koşuda kontrol edilmeli).
- **Ö-2 bir kilit testi.** Mevcut kod zaten alarm yazmıyor; test davranışı sabitliyor, düzeltme getirmiyor.

## Açık sorular

1. `intake-repo.ts findLanded` gizli kişi id'sini döndürmeye devam etsin mi, yoksa `primaryContactId` gizliyken null mu dönsün? (Karar gerekiyor.)
2. DSAR dışa aktarması gizli kişiyi içermeli mi? (Avukat görüşü.)

## Sonraki adım

1. `git push -u origin task/ng-516` (`E2E_PORT` boş bir port ile; kanca gate sırasında bekleyecek — yeniden başlatılmayacak, kilit dizini silinmeyecek).
2. Dev'e PR aç; PR gövdesinde kabul kriterleri işaretli.
3. Kart: `review` (`merge_state: isolated`), DoD işaretleri kanıtlarla.
4. Ortam temizliği: `docker rm -f ng516-pg` (iş bitince).
