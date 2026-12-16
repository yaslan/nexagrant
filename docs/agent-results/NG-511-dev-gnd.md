# NG-511 — İlk mesaj bilgileri (kiracı ayarı, Q7 beş parça)

**Hüküm: GEÇTİ (yerel WSL koşumu).** Kiracı sahibi/yöneticisi beş Q7 bilgisini ayar sayfasında girer ve kaydeder; konsorsiyum aday ekranında eksik-alan uyarısı kalkar ve alıcı girildiğinde gönder düğmesi açılır. MEMBER ayar sayfasına erişemez (403) ve form görmez.

**Platform beyanı:** Yalnız WSL Ubuntu-24.04 (Windows host, WSL içinde node/pnpm/Postgres 16 + pgvector konteyneri, port 5611). macOS ve yerel Windows native koşumu YAPILMADI (bu worktree'de ayrı bir makine gerektirmez; CI/mac koşumu bu rapor kapsamında değil).

**Dal/Commit:** `task/ng-511` (taban `cd7f0c8b`, NG-97). Push YOK.

**Sonuç dosyası yolu notu:** Görev metni `NG-511-fe-gnd.md` diyor; brief ve ajan kuralı `NG-511-dev-gnd.md` diyor. Brief'in açık yolu seçildi.

## Ne yapıldı

- `src/lib/email/first-contact-settings.ts`: `FirstContactSettingsSchema` (Zod, `.strict()`, beş alan, trim + boş değil, https zorunlu URL, uzunluk sınırları 200/500/2048), `SENDABLE_FIRST_MESSAGE_FIELDS` (`FIRST_MESSAGE_FIELDS`'tan süzülmüş, alan adları içe aktarılmış), `withFirstContact` (diğer `settings` anahtarlarını korur).
- `settings/first-message/actions.ts`: `saveFirstContactAction` — `requireTenantAction({ can: 'send_first_message' })` (yalnız TENANT_OWNER/TENANT_ADMIN), Zod doğrulama, `withTenant` içinde `Tenant.settings.firstContact` güncellemesi, `AuditEvent` (`tenant.first_contact.updated`).
- `settings/first-message/page.tsx`: `requireTenantPageRole(locale, 'send_first_message')` (yetkisizde 403); eksik alanlar `missingFirstMessageFields` ile, `optOutUrl` hariç (sunucu ekler).
- `settings/first-message/first-message-form.tsx`: istemci formu, `useActionState`, beş girdi, TR/EN metin.
- Rota: `src/lib/routes.ts` (`settingsFirstMessage`, TR `ayarlar/ilk-mesaj`, EN `settings/first-message`), `src/lib/modules/route-catalog.ts`, TR takma ad sayfası `ayarlar/ilk-mesaj/page.tsx`.
- Kenar çubuğu: `src/components/SidebarNav.tsx` — yalnız `canManageUsers` bloğunda.
- i18n: `messages/tr.json` ve `messages/en.json` — `Navigation.firstMessage`, `settings.firstMessage.*`. `pnpm i18n:check` geçti.
- Birim testi: `src/lib/email/__tests__/first-contact-settings.test.ts`.
- E2E: `tests/e2e/ng511-first-message-settings.spec.ts`.

## Kanıt (ham çıktı)

**Birim testi** (`pnpm exec vitest run src/lib/email/__tests__/first-contact-settings.test.ts`):
```
 ✓ src/lib/email/__tests__/first-contact-settings.test.ts (10 tests)
 Test Files  1 passed (1)
      Tests  10 passed (10)
```

**Typecheck, lint, i18n** (son koşum):
```
LINT_EXIT=0
TC_EXIT=0
i18n: ✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.
```
(Lint'teki tek uyarı — test dosyasındaki kullanılmayan `_omitted` değişkeni — düzeltildi ve yeniden koşuldu.)

**E2E** (`E2E_PORT=3511 pnpm exec playwright test tests/e2e/ng511-first-message-settings.spec.ts --reporter=line`):
```
Running 2 tests using 1 worker
[1/2] [chromium] › tests/e2e/ng511-first-message-settings.spec.ts:120:5 › NG-511: admin saves the Q7 parts; the consortium candidate warning goes away and send can be enabled
[2/2] [chromium] › tests/e2e/ng511-first-message-settings.spec.ts:166:5 › NG-511: a MEMBER is refused the settings page and sees no form
  2 passed (18.2s)
E2E_EXIT=0
```

Admin testi neyi doğrular: ayar sayfasında `first-message-settings-missing` görünür → beş alan doldurulup kaydedilir (`first-message-settings-saved`) → DB'deki `Tenant.settings.firstContact` tam olarak beş alanla eşittir → konsorsiyum ekranında `seat-outreach-drafts` içinde `first-message-missing` yoktur, `first-message-send` önce devre dışı (alıcı yok), alıcı girilince etkin. Gönder tıklanmaz; adım `DRAFTED` kalır.

MEMBER testi: sayfa yanıtı HTTP 403, `first-message-settings-form` ve `first-message-settings-save` yok.

**Fail→pass:** Ayrı bir "kırmızı" koşu yapılmadı; testler ilk koşuda geçti. Bu, "önce başarısız" kanıtı olmadığı anlamına gelir.

## Değişen dosyalar

- `messages/en.json`, `messages/tr.json`
- `src/components/SidebarNav.tsx`
- `src/lib/modules/route-catalog.ts`, `src/lib/routes.ts`
- `src/app/[locale]/(app)/[workspace]/ayarlar/ilk-mesaj/page.tsx` (yeni)
- `src/app/[locale]/(app)/[workspace]/settings/first-message/{actions.ts,page.tsx,first-message-form.tsx}` (yeni)
- `src/lib/email/first-contact-settings.ts` (yeni)
- `src/lib/email/__tests__/first-contact-settings.test.ts` (yeni)
- `tests/e2e/ng511-first-message-settings.spec.ts` (yeni)
- `docs/agent-results/NG-511-dev-gnd.md` (bu dosya)

Commit dışında bırakılanlar: `.env` (sır içerir, commit edilmez), worktree dışı dosyalar.

## Riskler

- **NG-422 spec'i kırık (bu dalda, NG-511'den önce):** `tests/e2e/ng422-consortium-drafts.spec.ts` `seat-outreach-mailto` test kimliğini bekliyor; bu kimlik kaynakta yok (NG-97 mailto'yu gönder düğmesiyle değiştirdi). Bu spec çalıştırılmadı ve değiştirilmedi; NG-511 kapsamı dışında.
- **MEMBER'ın kaydetme engeli yalnız sayfa seviyesinde e2e ile sınandı.** Sunucu eylemine (`saveFirstContactAction`) doğrudan MEMBER çağrısı e2e'de ayrıca denenmedi; koruma `requireTenantAction` ile kodda var.
- **Tek kiracı, tek koşum:** Yalnız yerel WSL.
- **Kapı (gate) koşmadı:** `pnpm gate` tam kapı değil; yalnız lint, typecheck, i18n, birim ve hedefli e2e koşuldu.
- **Anahtar paylaşımlı satır:** `first_message_send_enabled` e2e'de `true` yapılır ve afterAll'da eski değere döner (yoksa siler). Paralel bir koşu aynı DB'de çalışırsa çakışabilir.

## Açık sorular

- Sonuç dosyası adı: `NG-511-dev-gnd.md` mi `NG-511-fe-gnd.md` mi? Brief'e göre `dev-gnd` seçildi.
- NG-422 spec'inin güncellenmesi (`seat-outreach-mailto` → `first-message-send`) ayrı bir kart mı olsun?

## Sonraki adım

1. Ayrı bir `task/ng-511` commit'i (yalnız yukarıdaki dosyalar), push YOK.
2. Board kartını güncelle, `DONE:st1` gönder.
3. NG-422 spec'i için ayrı kart aç.
