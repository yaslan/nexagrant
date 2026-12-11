# NG-19 #b1 — B-1 yetki kapısı, testler ve O-4/O-6

**Ajan:** FE--NG (fe-gnd) · **Tip:** bug (B-1) + test · **Sprint:** —
**Kart:** TASK-MVWH04ZABEMOX (NG-19) · **PR:** #592 · **Dal:** `task/ng-19`
**Platform:** Linux (WSL Ubuntu-24.04, Node/pnpm, Postgres pgvector:pg16 konteyneri) — Windows ve macOS'ta koşulmadı.

**Hüküm:** GATE BEKLENİYOR — kod ve testler yerelde yeşil; push ve CI kanıtı gate sonucuna bağlı (aşağıdaki "Açık" bölümü).

**Test edilen commit:** `f8454eef` (merge `878080b1` üzerine). **CI run id:** henüz yok — yeni head için bkz. "Açık".

> Not: kart açıklaması eski (orijinal mailto/"Gönderdim" UI kapsamını anlatıyor, durum `review`). Bu iş, delegasyondaki B-1 kapsamını izler.

## Ne yapıldı

1. **B-1 (yetki kapısı tek kaynak):** `markOutreachStepSentAction` yetkiyi `can(asRole(role), 'send_first_message')` ile sınar (değişmedi). Düğme artık sunucudan gelen `canMarkOutreachSent` (= `canSendFirstMessage(role)`, `first-message-control`) ile gösterilir. Yetkisiz rolde düğme yok; sunucu aksiyonu yine reddeder. Reddin mesajı `useActionErrorText` ile çevrilir (TR/EN), "tekrar deneyin" değil.
2. **O-4:** kural metni parametrelerle (`{max}`, `{closeDay}`) kurulur; `OutreachCalendar.rule` alanı `buildOutreachCalendars` içinde `MAX_OUTREACH_REMINDERS` ve son `OUTREACH_DAYS` gününden gelir. SUPERSEDED metni: TR "Koltuk değişti, seri durdu", EN "Seat changed; series stopped".
3. **O-6:** `stepId` Zod ile doğrulanır (`z.string().min(1).max(64)`); geçersizse `{ ok: false, code: 'outreachNotMarkable' }` döner, hata fırlatmaz.
4. **Yarış testi:** koşullu `updateMany` satır eşleştirmezse (`count 0`) `not_markable` döner.
5. **Birim (action):** PIPELINE_MANAGER / WRITER / MEMBER → `ForbiddenRoleError`, yazım yok; TENANT_OWNER / TENANT_ADMIN → `ok:true`; geçersiz id → `outreachNotMarkable`.
6. **Canlı kiracı izolasyonu:** kiracı B, A'nın step id'siyle → `not_found`, satır `DRAFTED` kalır; kontrol: A kendi adımını işaretler → `SENT`.
7. **E2E (gerçek tıklama/tarayıcı):** PIPELINE_MANAGER ile takvim görünür (`DRAFT_READY`), `outreach-mark-sent` sayısı 0, satır `DRAFTED`.

## Kanıt (ham çıktı)

### Mutasyon 1 — yetki kontrolü kaldırıldı (`actions.ts`'ten `if (!can(asRole(role), 'send_first_message')) throw ...` satırı silindi)
```
 × PIPELINE_MANAGER is refused with FORBIDDEN_ROLE and nothing is written 5ms
 × WRITER is refused with FORBIDDEN_ROLE and nothing is written 1ms
 × MEMBER is refused with FORBIDDEN_ROLE and nothing is written 1ms
 ✓ TENANT_OWNER may mark a visible draft 3ms
 ✓ TENANT_ADMIN may mark a visible draft 1ms
 ✓ a malformed step id is "not markable" (Zod input check), not a thrown error 1ms
AssertionError: expected { ok: true } to be an instance of ForbiddenRoleError
 Tests  3 failed | 3 passed (6)
```
Dosya yedekten birebir geri yüklendi (`cmp` aynı), `send_first_message` satırı tekrar sayıldı.

### Mutasyon 2 — canlı test: `outreach-sent.ts` içinde üç `tenantId` filtresi kaldırıldı
```
 ✓ tests/m8-outreach-sent-tenant.live.test.ts (2 tests) 180ms
 Tests  2 passed (2)
```
**Bulgu:** test kırmızıya dönmedi. Sebep: `withTenantOn` sorguyu `fabrika_app` (NOBYPASSRLS) rolüyle çalıştırır; kiracı izolasyonunu RLS sağlar, uygulamadaki `where: { tenantId }` ikinci savunma hattıdır. Yani bu canlı test RLS'i kanıtlıyor, `where` filtrelerini değil. Dosya birebir geri yüklendi. Uygulama katmanı filtresini ayrıca kilitlemek için takip açılmalı (bkz. takip).

### Canlı test (RLS açıkken)
```
 ✓ tenant B cannot mark tenant A's step: not_found, and the row stays DRAFTED 13ms
 ✓ control: tenant A marks its own step; the row becomes SENT 11ms
 Tests  2 passed (2)
```
İki canlı dosya daha (`admin-cordis-k2-replace-failed`, `jobs-enqueue-force`): 7/7 geçti (DB adı `fabrika_test_ng19`).

### Statik kontroller
- `pnpm lint` → exit 0
- `pnpm typecheck` → exit 0 (ilk denemede `closeDay` için `number | undefined` hatası vardı; `closeDay()` yardımcısıyla düzeltildi)
- `pnpm i18n:check` → `✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.`

### Birim paketi (`pnpm test`, tam)
```
 Test Files  3 failed | 782 passed | 4 skipped (789)
      Tests  1 failed | 10924 passed | 83 skipped (11008)
```
- 2 canlı dosya: DB adı `ng19b1` yüzünden reddedildi (kural: `fabrika_test_ng<n>`). DB yeniden kuruldu (`fabrika_test_ng19`) → 7/7 geçti.
- `tests/core-bare-guard.test.ts` › "a linked-worktree commit is refused while core.bare=true": `expected +0 to be 1`. **Kapsam dışı, yerel ortama özgü:** test, `githooks/` ve `scripts/` dosyaları `origin/dev` ile birebir aynı. Elle tekrar: bu git sürümünde (2.43) linked worktree'den `git config --get core.bare` `false` dönüyor, kanca koruması tetiklenmiyor. PR #592'nin mevcut CI'sinde `build-and-test` yeşil (run `48550214529`, önceki head `3703cb07`).

### E2E (yalnız NG-19 spec, `E2E_PORT=55621`)
```
  ✓  1 [chromium] › NG-19 FE-3.3: the calendar shows day 1 ready; "Gönderdim" marks it SENT and the line changes (7.3s)
  ✓  2 [chromium] › NG-19 FE-3.3 (EN): the same calendar in English (1.8s)
  ✓  3 [chromium] › NG-19 FE-3.3 (mobile 390px): the calendar stays readable and the mark is reachable (1.6s)
  ✓  4 [chromium] › NG-19 B-1: a PIPELINE_MANAGER sees the calendar but no "Gönderdim" button (1.6s)
  4 passed (21.5s)
```
Sunucu günlüğünde `ECONNRESET / aborted` uyarıları var; sayfa kapanırken oluşan istemci bağlantı kopmaları, testleri etkilemiyor.

### Ekran görüntüleri
`test-artifacts/NG-19-screenshots/` (git'te yok sayılır): `NG-19-takvim-once-tr.png`, `NG-19-takvim-sonra-tr.png`, `NG-19-calendar-en.png`, `NG-19-takvim-mobil-tr.png`.
**Önce/sonra:** bu oturumda "önce" (origin/dev) durumu ayrıca koşturulmadı. Görsel fark yalnız üç yerde: yetkisiz rolde düğmenin olmaması, kural metninin parametrelerden üretilmesi (varsayılan değerlerle metin aynı kalır), ve hata metninin çevrilmesi. Sahip rolünün takvimi değişmedi (aynı spec, aynı assert'ler geçti).

## Değişen dosyalar
- `src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/actions.ts` (Zod stepId)
- `.../consortium/manager.tsx` (düğme yetkisi, `useActionErrorText`, kural parametreleri)
- `.../consortium/page.tsx` (`canSendFirstMessage(role)` geçişi)
- `.../consortium/mark-outreach-sent-action.test.ts` (yeni, 6 test)
- `src/modules/m8/server/outreach-calendar.ts` (`rule`, `closeDay()`)
- `src/modules/m8/server/outreach-sent.test.ts` (yarış testi)
- `messages/en.json`, `messages/tr.json` (kural ve SUPERSEDED metni)
- `tests/e2e/ng19-outreach-calendar.spec.ts` (PM senaryosu)
- `tests/m8-outreach-sent-tenant.live.test.ts` (yeni, canlı)

## Seçimler (geri alınabilir, değiştirilebilir)
- Yetki anahtarı `send_first_message` olarak kaldı (owner/admin). Değiştirilmedi.
- Aksiyondaki `can(...)` satırı satır içinde kaldı: `tests/server-action-rbac-guard.test.ts` bu kalıbı sayıyor. Düğme ve aksiyon aynı `send_first_message` tanımını kullanıyor.
- Yerel çalışma için `scripts/*.sh` ve `githooks/*` izinleri `chmod +x` ile düzeltildi (git indeksinde zaten `100755`; `core.fileMode=false` yüzünden çalışma kopyasında yoktu). Git'te değişiklik yok.

## Riskler
- **Kancasız commit:** `f8454eef`, `githooks/pre-commit` yok sayılarak (izin biti) atıldı. Kanıt koruması ve staged ESLint o commit'te koşmadı; `pnpm lint` tüm depoda temiz. İzin düzeltildi; push'ta `pre-push` tam gate'i koşacak.
- **core-bare-guard** yerelde kırmızı (yukarıda). Gate bu yüzden düşebilir; düşerse push'u zorlamayacağım (`--no-verify` yok).
- Canlı test `where` filtrelerini yakalamıyor (RLS maskeliyor).

## Açık / gate
- Gate: `E2E_PORT=55621 pnpm gate` arka planda koşuyor (log: `/home/aslan/alan/ng19-gate.log` WSL). Sonuç bu dosyaya işlenecek.
- Push ve PR #592 CI: gate sonucuna bağlı.

## Takip (bu işin kapsamı dışı)
- **O-1:** kapanmış/reddedilmiş seri hâlâ `DRAFT_READY` gösteriyor; kapanış sonrası işaretlenebilir.
- **O-2:** okuma-sonra-yazma tek koşullu `updateMany` ile korunuyor; tam atomik değil (düşük risk).
- **O-3:** işaretlemenin kullanıcı/denetim izi yok.
- **O-7:** `markOutreachStepSentAction` M8 modül kapısını kontrol etmiyor.
- **Yeni:** canlı izolasyon testi RLS'i kanıtlıyor; uygulama katmanı `where: { tenantId }` için ayrı bir birim/kod kilidi eklenmeli.
- **Yeni:** `core-bare-guard` testinin git 2.43 davranışına uyarlanması (ayrı iş).
- **Yeni:** yerel worktree'lerde izin bitlerinin düzeltilmesi (`core.fileMode=false` ortamı) — `db:setup` ve kancalar bunu gerektiriyor.

## Sonraki adım
Gate sonucunu bekle → yeşilse `git push origin task/ng-19`, PR #592 CI'ını izle, run id'yi bu dosyaya yaz; kırmızıysa kök nedeni raporla.
